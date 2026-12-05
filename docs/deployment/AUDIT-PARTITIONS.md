# Audit-log partitions (Phase 9c)

`audit_logs` is `PARTITION BY RANGE (created_at)`, one partition per UTC month, on Postgres (PHASE-9C-CONTRACT §3,
P9C-3 – P9C-5). Pieces (API-owned): migration `2026_12_18_000100_partition_audit_logs`, command
`audit:ensure-partitions {--months=3}` (scheduled daily 02:50 UTC, one server), and the SECURITY DEFINER functions
`audit_logs_ensure_partitions(int)`, `audit_logs_partition_status()`, `audit_logs_secure_partition(regclass)`,
`audit_logs_partition_bounds()`.

Partitions: `audit_logs_legacy` (the old table, attached `FROM (MINVALUE) TO (B)`), `audit_logs_YYYY_MM` (monthly,
created 3 months ahead) and `audit_logs_default` (catches anything else, so an audit insert never fails). Partitions
are **kept forever**; nothing here drops, detaches for good, archives or deletes audit rows (S381). Every partition has
RLS enabled + forced with no policy and no privileges for `storeplix_app`, `storeplix_admin` or `PUBLIC` (P9C-5):
all access goes through the parent.

**ASSUMPTION (Q412).** Production commands assume db-1 with the superuser `postgres` and the schema owner
`storeplix_owner` (RUNBOOK §2). `compose.prod.yml` does not exist yet ([README §7](README.md#7-go-live-blockers)).

## 1. The migration window (one-time, at the 9c deploy)

The migration is **atomic, not online** (contract choice): one transaction with `lock_timeout`
(`AUDIT_PARTITION_LOCK_TIMEOUT` → `tenancy.audit_partition_lock_timeout`, default 10 s, while *waiting* for locks).

| Phase | Audit writes | Audit reads | Rest of the app |
|---|---|---|---|
| build the `(id, created_at)` unique index | **wait** (SHARE lock) | work | works |
| PK swap → rename → validate the bound CHECK (full scan) → attach → partitions → grants → COMMIT | **wait** | **wait** (ACCESS EXCLUSIVE) | works, but every request that writes an audit row waits (logins, settings, admin actions) |

So every audited action stalls for the whole migration. Plan it as a short **maintenance window**:

1. **Measure first** on a restored copy of production (BACKUP-RESTORE §5 drill restores one): run the migration there
   and record the time (`\timing` around `php artisan migrate --force --database=pgsql_owner`, or the API's measured
   number on ≥ 1 M rows from the Phase 9c API report). Rough expectation: dominated by the index build and the CHECK
   scan, both linear in the row count. **No production number exists yet.**
2. Window = measured time × 2 + 5 min. Below ~30 s: deploy normally in a quiet hour. Above: maintenance page for the
   dashboards (storefronts keep working; shoppers do not write audit rows except through orders, which then wait).
3. Before: a fresh backup ([BACKUP-RESTORE.md §2.5](BACKUP-RESTORE.md#25-stanza-check-first-full-backup) `run-backup.sh diff`).
   Check nothing long-running holds `audit_logs`:
   `SELECT pid, now()-xact_start, left(query,80) FROM pg_stat_activity WHERE query ILIKE '%audit_logs%' AND state <> 'idle';`
4. Run the deploy's `migrate` step (DEPLOY.md). If it fails with `lock timeout` / `canceling statement due to lock
   timeout`, **nothing changed** (rolled back; the old plain table works): find the blocker (step 3 query) and retry.
   Any other failure: also rolled back; stop and escalate with the error.
5. After:
   ```sql
   SELECT c.relname, pg_get_expr(c.relpartbound, c.oid) FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
    WHERE i.inhparent = 'public.audit_logs'::regclass ORDER BY 1;         -- legacy, 4 monthly, default
   SELECT count(*) FROM audit_logs;                                      -- = the count taken before
   SELECT * FROM audit_logs_partition_status();                          -- months_ahead >= 3, default_rows 0
   ```
   and as `storeplix_app`: `SELECT 1 FROM audit_logs_legacy LIMIT 1;` → `permission denied`.

Rollback: the migration is forward-only once merged; `down()` exists for CI/local only. If the partitioned table
misbehaves in production, roll the **release** back (ROLLBACK.md) — the old code reads and writes the parent like the
plain table — and escalate; do not run `migrate:rollback`.

## 2. Daily: months ahead

`audit:ensure-partitions --months=3` runs daily. Metrics: `storeplix_audit_partition_months_ahead` (should be ≥ 3 after
02:50 UTC) and `storeplix_audit_default_partition_rows` (should be 0; capped count).

- `months_ahead` < 3 → the scheduler did not run it, or it failed. Run it by hand on one app VM:
  `php artisan audit:ensure-partitions --months=3`. Exit 0 = done (idempotent, safe to repeat).
- It exits non-zero and logs `audit.partition_default_conflict` → §3. **It created nothing, moved nothing.** Inserts
  keep working (they land in the right partition, or in `audit_logs_default`).

## 3. Rows in the default partition (the reviewed fix)

Rows land in `audit_logs_default` only when their month has no partition: the job did not run for > 3 months, or a
`created_at` far from now (clock error, imported data). Postgres then refuses to create that month while the default
holds rows of it, so the job stops (SQLSTATE `SP901`, detail = the month).

**Two people. A reviewed change ticket with the counts below. Never delete audit rows; this moves them into the month
partition inside one transaction, with counts checked before COMMIT.**

1. Look (as `storeplix_owner` or `postgres`):
   ```sql
   SELECT date_trunc('month', created_at) AS month, count(*), min(created_at), max(created_at)
     FROM audit_logs_default GROUP BY 1 ORDER BY 1;
   ```
   Months far in the past or future → a clock or data problem: find the source before fixing (wrong server time, an
   import). Record the output in the ticket.
2. Backup of what you will touch:
   `pg_dump -U postgres -d storeplix -t public.audit_logs_default -Fc -f /var/backups/audit_default_$(date -u +%F).dump`
3. The move, **per month** `M` (here 2027-03), as `storeplix_owner` (owns the tables, BYPASSRLS, so the forced RLS of
   the partitions does not hide rows). `SET TIME ZONE 'UTC'` matters: the bounds are UTC months.
   ```sql
   BEGIN;
   SET LOCAL TIME ZONE 'UTC';
   SET LOCAL lock_timeout = '10s';
   -- Audit writes wait from here to COMMIT (seconds for a few thousand rows).
   ALTER TABLE public.audit_logs DETACH PARTITION public.audit_logs_default;
   CREATE TABLE public.audit_logs_2027_03 PARTITION OF public.audit_logs
     FOR VALUES FROM ('2027-03-01 00:00:00') TO ('2027-04-01 00:00:00');
   SELECT public.audit_logs_secure_partition('public.audit_logs_2027_03'::regclass);   -- RLS forced, grants revoked
   WITH moved AS (
     DELETE FROM public.audit_logs_default
      WHERE created_at >= '2027-03-01 00:00:00' AND created_at < '2027-04-01 00:00:00'
     RETURNING *)
   INSERT INTO public.audit_logs_2027_03 SELECT * FROM moved;
   -- Checks: the two numbers must match the step-1 count for this month; the default must hold none of it.
   SELECT count(*) FROM public.audit_logs_2027_03;
   SELECT count(*) FROM public.audit_logs_default WHERE created_at >= '2027-03-01' AND created_at < '2027-04-01';  -- 0
   ALTER TABLE public.audit_logs ATTACH PARTITION public.audit_logs_default DEFAULT;
   -- Partition rules still hold for the new table:
   SELECT relrowsecurity, relforcerowsecurity, relacl FROM pg_class WHERE oid = 'public.audit_logs_2027_03'::regclass;
   --   t | t | {storeplix_owner=…}   (no storeplix_app, storeplix_admin or PUBLIC entry)
   COMMIT;   -- or ROLLBACK if any number is off: nothing changes
   ```
   The partition name and bounds must be exactly `audit_logs_YYYY_MM` and whole UTC months, as the function creates
   them; otherwise `audit_logs_partition_bounds()` raises `unexpected partition bound`.
4. `php artisan audit:ensure-partitions --months=3` → exit 0; `SELECT * FROM audit_logs_partition_status();` →
   `default_rows 0`. Close the ticket with both outputs. Keep the dump with the ticket's retention.

Why not just delete them, or leave them: deleting breaks S381 (audit rows are append-only and kept forever); leaving
them blocks every future partition, so the default would slowly take all new rows.

## 4. What was run

INFRA ran the migration only as part of `migrate` on an **empty** load-stack database (it completed; no row count, no
timing). On that throwaway database (2026-12-02) INFRA then ran §3 end to end: 3 rows dated 2027-05-15 inserted through
the parent landed in `audit_logs_default`; `audit:ensure-partitions --months=6` exited 1, logged
`audit.partition_default_conflict` and created nothing (still 5 partitions); the §3 step 3 transaction, exactly as
written, moved the 3 rows into a new `audit_logs_2027_05` (RLS enabled + forced, ACL owner only, 0 rows left in the
default for that month) and re-attached the default; `audit:ensure-partitions --months=6` then exited 0 ("Created 2
partitions"), `audit_logs_partition_status()` = `6 | 0`, the 3 rows were still readable through the parent, and
`storeplix_app` got `permission denied` on the new partition. **Not run**: anything with production-sized data, the
migration's lock time (API report), or the step 2 dump. Dry-run on a restored copy before the first production use.
