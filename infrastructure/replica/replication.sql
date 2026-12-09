-- Store Plix: streaming-replication role and slot (PHASE-9C-CONTRACT §2.4, ADR 0033).
--
-- Runs on the PRIMARY as a SUPERUSER with psql, once per cluster. Idempotent: attributes and password are re-applied.
--   * compose `replica` profile: runs on a fresh pgdata_replica_primary volume, after 01-roles.sql.
--   * production: docs/deployment/READ-REPLICA.md §2 (password from the environment, never with -v or on a command line).
-- It is NOT in infrastructure/docker/postgres/initdb/, which the dev database runs: that database is never a primary.
--
-- storeplix_admin      + pg_read_all_stats (the API's replica lag probe; see below).
-- storeplix_replicator  LOGIN REPLICATION and nothing else: no table privileges, member of no role. pg_hba.conf
--                       lets it open only replication connections, from the private network, with SCRAM. A base backup
--                       still copies the whole cluster: treat its password like a superuser's.
--
-- Environment (both required):
--   STOREPLIX_REPLICATION_PASSWORD, STOREPLIX_REPLICATION_SLOT

\set ON_ERROR_STOP on
\getenv replication_pw STOREPLIX_REPLICATION_PASSWORD
\getenv replication_slot STOREPLIX_REPLICATION_SLOT

-- An unset or empty value must stop here: `PASSWORD ''` would store no password at all. (\getenv leaves the variable
-- undefined when the environment variable is missing, so test that first: an undefined :'x' is not interpolated.)
\if :{?replication_pw}
\else
  DO $$ BEGIN RAISE EXCEPTION 'STOREPLIX_REPLICATION_PASSWORD must be set (12 characters or more)'; END $$;
\endif
\if :{?replication_slot}
\else
  DO $$ BEGIN RAISE EXCEPTION 'STOREPLIX_REPLICATION_SLOT must be set'; END $$;
\endif
SELECT length(:'replication_pw') >= 12 AS pw_ok, :'replication_slot' ~ '^[a-z0-9_]{1,63}$' AS slot_ok \gset
\if :pw_ok
\else
  DO $$ BEGIN RAISE EXCEPTION 'STOREPLIX_REPLICATION_PASSWORD must be 12 characters or more'; END $$;
\endif
\if :slot_ok
\else
  DO $$ BEGIN RAISE EXCEPTION 'STOREPLIX_REPLICATION_SLOT must be lower-case letters, digits and underscores'; END $$;
\endif

SELECT NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'storeplix_replicator') AS create_replicator \gset
\if :create_replicator
  CREATE ROLE storeplix_replicator;
\endif
-- Keep the password out of the server log even when statements are logged.
SET log_statement = 'none';
SET log_min_error_statement = 'panic';
SET log_min_duration_statement = -1;
ALTER ROLE storeplix_replicator LOGIN REPLICATION PASSWORD :'replication_pw'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT CONNECTION LIMIT 4;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member
              WHERE r.rolname = 'storeplix_replicator') THEN
    RAISE EXCEPTION 'storeplix_replicator must not be a member of any role';
  END IF;
END
$$;

-- A physical slot keeps the WAL its standby still needs. It reserves nothing before the standby first connects, and
-- max_slot_wal_keep_size caps what it can keep afterwards (a dead standby must not fill the disk).
SELECT pg_create_physical_replication_slot(:'replication_slot')
 WHERE NOT EXISTS (SELECT 1 FROM pg_replication_slots WHERE slot_name = :'replication_slot');

-- The API's replica health probe (PgReplicaProbe, on the pgsql_admin_replica connection) reads
-- pg_stat_wal_receiver.status, which PostgreSQL shows only to members of pg_read_all_stats. Without it an idle primary
-- reads as lag and the replica is never used. The grant is made here, on the primary, and replicates to the standby.
-- Smallest predefined role that shows the column; storeplix_admin already has far more (BYPASSRLS, DML on every table).
-- Never granted to storeplix_app. Skipped when the role does not exist yet (run this file again after 01-roles.sql).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'storeplix_admin') THEN
    GRANT pg_read_all_stats TO storeplix_admin;
  ELSE
    RAISE NOTICE 'storeplix_admin does not exist: pg_read_all_stats not granted (run 01-roles.sql, then this file again)';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'storeplix_app') AND pg_has_role('storeplix_app', 'pg_read_all_stats', 'MEMBER') THEN
    RAISE EXCEPTION 'storeplix_app must not be a member of pg_read_all_stats';
  END IF;
END
$$;

SELECT rolname, rolsuper, rolreplication, rolbypassrls, rolconnlimit FROM pg_roles WHERE rolname = 'storeplix_replicator';
SELECT slot_name, slot_type, active FROM pg_replication_slots WHERE slot_name = :'replication_slot';
