<?php

declare(strict_types=1);

namespace App\Domain\Tenancy\Database;

use Illuminate\Database\ConnectionInterface;
use Throwable;

/**
 * PHASE-9C §3 (P9C-3 – P9C-5, S380 – S382): monthly RANGE partitions of `audit_logs` on Postgres.
 *
 * - The parent carries the policies (RlsPolicies::enable) and the grants (app SELECT, INSERT; admin as before).
 * - Every partition (the attached legacy table, the monthly ones and `audit_logs_default`) has RLS enabled + forced, NO
 *   policy, and no privilege for storeplix_app, storeplix_admin or PUBLIC: direct partition access would skip the
 *   parent's policies, so it is closed and every read and write goes through the parent.
 * - New partitions come only from the SECURITY DEFINER function `audit_logs_ensure_partitions(int)` (schema owner, fixed
 *   search_path, bounded argument, EXECUTE for storeplix_admin only), called by `audit:ensure-partitions`.
 * - If `audit_logs_default` holds rows of a month that must be created, the function raises SQLSTATE SP901 and creates
 *   nothing; nothing is ever moved or deleted (S381).
 *
 * Postgres only; callers check the driver. sqlite keeps the plain table.
 */
final class AuditPartitions
{
    public const PARENT = 'audit_logs';

    public const LEGACY = 'audit_logs_legacy';

    public const DEFAULT = 'audit_logs_default';

    /** SQLSTATE raised when the default partition holds rows of a month that must be created. */
    public const DEFAULT_CONFLICT = 'SP901';

    public const MIN_MONTHS = 1;

    public const MAX_MONTHS = 12;

    /** The default partition row gauge never counts past this (a scrape never counts a huge table). */
    public const DEFAULT_ROWS_CAP = 10000;

    /** Functions this class installs (dropped by the migration's down()). */
    public const FUNCTIONS = [
        'audit_logs_ensure_partitions(integer)',
        'audit_logs_partition_status()',
        'audit_logs_secure_partition(regclass)',
        'audit_logs_partition_bounds()',
    ];

    /**
     * (Re)creates the helper functions. Run as the schema owner (the migration): the owner owns the definer functions.
     */
    public static function installFunctions(ConnectionInterface $db): void
    {
        foreach (self::FUNCTIONS as $signature) {
            $db->statement("DROP FUNCTION IF EXISTS public.{$signature}");
        }

        // Bounds of every partition of audit_logs as timestamptz (UTC); [lo, hi). MINVALUE / MAXVALUE = -/+ infinity.
        $db->statement(<<<'SQL'
            CREATE FUNCTION public.audit_logs_partition_bounds()
            RETURNS TABLE (part regclass, lo timestamptz, hi timestamptz, is_default boolean)
            LANGUAGE plpgsql STABLE
            SET search_path = pg_catalog, public, pg_temp
            SET timezone = 'UTC'
            AS $fn$
            DECLARE
                r record;
                m text[];
            BEGIN
                FOR r IN
                    SELECT c.oid::regclass AS rel, pg_catalog.pg_get_expr(c.relpartbound, c.oid) AS b
                      FROM pg_catalog.pg_inherits i
                      JOIN pg_catalog.pg_class c ON c.oid = i.inhrelid
                     WHERE i.inhparent = 'public.audit_logs'::regclass
                LOOP
                    part := r.rel;
                    IF r.b = 'DEFAULT' THEN
                        lo := NULL; hi := NULL; is_default := true;
                        RETURN NEXT;
                        CONTINUE;
                    END IF;
                    m := pg_catalog.regexp_match(r.b, '^FOR VALUES FROM \((.*)\) TO \((.*)\)$');
                    IF m IS NULL THEN
                        RAISE EXCEPTION 'unexpected partition bound on %', r.rel;
                    END IF;
                    lo := CASE m[1] WHEN 'MINVALUE' THEN '-infinity'::timestamptz WHEN 'MAXVALUE' THEN 'infinity'::timestamptz
                                    ELSE pg_catalog.btrim(m[1], '''')::timestamptz END;
                    hi := CASE m[2] WHEN 'MINVALUE' THEN '-infinity'::timestamptz WHEN 'MAXVALUE' THEN 'infinity'::timestamptz
                                    ELSE pg_catalog.btrim(m[2], '''')::timestamptz END;
                    is_default := false;
                    RETURN NEXT;
                END LOOP;
            END
            $fn$
            SQL);

        // P9C-5 for one partition: RLS enabled + forced, no policy, no privilege for app / admin / PUBLIC.
        $db->statement(<<<'SQL'
            CREATE FUNCTION public.audit_logs_secure_partition(p_rel regclass)
            RETURNS void
            LANGUAGE plpgsql
            SET search_path = pg_catalog, public, pg_temp
            AS $fn$
            DECLARE
                v_policy name;
                v_role text;
            BEGIN
                IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_inherits
                                WHERE inhrelid = p_rel AND inhparent = 'public.audit_logs'::regclass) THEN
                    RAISE EXCEPTION '% is not a partition of audit_logs', p_rel;
                END IF;
                EXECUTE pg_catalog.format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', p_rel);
                EXECUTE pg_catalog.format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', p_rel);
                FOR v_policy IN SELECT polname FROM pg_catalog.pg_policy WHERE polrelid = p_rel LOOP
                    EXECUTE pg_catalog.format('DROP POLICY %I ON %s', v_policy, p_rel);
                END LOOP;
                EXECUTE pg_catalog.format('REVOKE ALL ON TABLE %s FROM PUBLIC', p_rel);
                FOREACH v_role IN ARRAY ARRAY['storeplix_app', 'storeplix_admin'] LOOP
                    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_role) THEN
                        EXECUTE pg_catalog.format('REVOKE ALL ON TABLE %s FROM %I', p_rel, v_role);
                    END IF;
                END LOOP;
            END
            $fn$
            SQL);

        // §3.2: creates the current month and p_months months ahead where no partition covers them. Idempotent, one
        // caller at a time (advisory lock). Checks every month against the default partition BEFORE creating any.
        $db->statement(<<<'SQL'
            CREATE FUNCTION public.audit_logs_ensure_partitions(p_months integer)
            RETURNS integer
            LANGUAGE plpgsql
            SECURITY DEFINER
            SET search_path = pg_catalog, public, pg_temp
            SET timezone = 'UTC'
            SET lock_timeout = '5s'
            AS $fn$
            DECLARE
                v_start timestamptz := pg_catalog.date_trunc('month', pg_catalog.now());
                v_month timestamptz;
                v_next timestamptz;
                v_default regclass;
                v_conflict boolean;
                v_missing timestamptz[] := ARRAY[]::timestamptz[];
                v_name text;
                i integer;
            BEGIN
                IF p_months IS NULL OR p_months < 1 OR p_months > 12 THEN
                    RAISE EXCEPTION 'audit_partition_months_out_of_range' USING ERRCODE = '22023';
                END IF;
                PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('storeplix.audit_logs_partitions'));

                SELECT b.part INTO v_default FROM public.audit_logs_partition_bounds() b WHERE b.is_default;

                FOR i IN 0..p_months LOOP
                    v_month := v_start + pg_catalog.make_interval(months => i);
                    v_next := v_month + interval '1 month';
                    IF NOT EXISTS (SELECT 1 FROM public.audit_logs_partition_bounds() b
                                    WHERE NOT b.is_default AND b.lo <= v_month AND b.hi > v_month) THEN
                        IF v_default IS NOT NULL THEN
                            EXECUTE pg_catalog.format(
                                'SELECT EXISTS (SELECT 1 FROM %s WHERE created_at >= $1 AND created_at < $2)', v_default)
                                INTO v_conflict USING v_month, v_next;
                            IF v_conflict THEN
                                RAISE EXCEPTION 'audit_default_partition_conflict'
                                    USING ERRCODE = 'SP901', DETAIL = pg_catalog.to_char(v_month, 'YYYY-MM');
                            END IF;
                        END IF;
                        v_missing := v_missing || v_month;
                    END IF;
                END LOOP;

                FOREACH v_month IN ARRAY v_missing LOOP
                    v_next := v_month + interval '1 month';
                    v_name := 'audit_logs_' || pg_catalog.to_char(v_month, 'YYYY_MM');
                    EXECUTE pg_catalog.format('CREATE TABLE public.%I PARTITION OF public.audit_logs FOR VALUES FROM (%L) TO (%L)',
                        v_name, pg_catalog.to_char(v_month, 'YYYY-MM-DD HH24:MI:SS'), pg_catalog.to_char(v_next, 'YYYY-MM-DD HH24:MI:SS'));
                    PERFORM public.audit_logs_secure_partition(pg_catalog.format('public.%I', v_name)::regclass);
                END LOOP;

                RETURN pg_catalog.cardinality(v_missing);
            END
            $fn$
            SQL);

        // Gauges: whole months after the current one covered by a non-default partition (0–24) and the default
        // partition's rows, counted up to the cap.
        $db->statement(<<<'SQL'
            CREATE FUNCTION public.audit_logs_partition_status(OUT months_ahead integer, OUT default_rows bigint)
            LANGUAGE plpgsql STABLE
            SECURITY DEFINER
            SET search_path = pg_catalog, public, pg_temp
            SET timezone = 'UTC'
            AS $fn$
            DECLARE
                v_start timestamptz := pg_catalog.date_trunc('month', pg_catalog.now());
                v_month timestamptz;
                v_default regclass;
                i integer;
            BEGIN
                months_ahead := 0;
                FOR i IN 1..24 LOOP
                    v_month := v_start + pg_catalog.make_interval(months => i);
                    EXIT WHEN NOT EXISTS (SELECT 1 FROM public.audit_logs_partition_bounds() b
                                           WHERE NOT b.is_default AND b.lo <= v_month AND b.hi >= v_month + interval '1 month');
                    months_ahead := i;
                END LOOP;
                SELECT b.part INTO v_default FROM public.audit_logs_partition_bounds() b WHERE b.is_default;
                IF v_default IS NULL THEN
                    default_rows := 0;
                ELSE
                    EXECUTE pg_catalog.format('SELECT count(*) FROM (SELECT 1 FROM %s LIMIT 10000) s', v_default) INTO default_rows;
                END IF;
            END
            $fn$
            SQL);

        foreach (self::FUNCTIONS as $signature) {
            $db->statement("REVOKE ALL ON FUNCTION public.{$signature} FROM PUBLIC");
        }
        if (RlsPolicies::roleExists($db, RlsPolicies::ADMIN_ROLE)) {
            $db->statement('GRANT EXECUTE ON FUNCTION public.audit_logs_ensure_partitions(integer) TO '.RlsPolicies::ADMIN_ROLE);
            $db->statement('GRANT EXECUTE ON FUNCTION public.audit_logs_partition_status() TO '.RlsPolicies::ADMIN_ROLE);
        }
    }

    public static function isPartitioned(ConnectionInterface $db): bool
    {
        return $db->selectOne("select c.relkind from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'public' and c.relname = ?", [self::PARENT])?->relkind === 'p';
    }

    /** @return list<string> every partition of audit_logs (pg_inherits), by name */
    public static function partitions(ConnectionInterface $db): array
    {
        return array_map(fn ($r) => (string) $r->relname, $db->select(
            "select c.relname from pg_inherits i join pg_class c on c.oid = i.inhrelid
              where i.inhparent = to_regclass('public.audit_logs') order by c.relname"
        ));
    }

    /** P9C-5 on every partition (idempotent). As the schema owner. */
    public static function secureAll(ConnectionInterface $db): void
    {
        foreach (self::partitions($db) as $partition) {
            $db->select('select public.audit_logs_secure_partition(?::regclass)', ['public.'.$partition]);
        }
    }

    /**
     * Runs the definer function. Returns the number of partitions created.
     *
     * @throws Throwable SQLSTATE SP901 (default partition conflict) or 22023 (months out of range)
     */
    public static function ensure(ConnectionInterface $db, int $months): int
    {
        return (int) $db->selectOne('select public.audit_logs_ensure_partitions(?) as created', [$months])->created;
    }

    /** @return array{months_ahead: int, default_rows: int}|null null when not partitioned (sqlite, before the migration) */
    public static function status(ConnectionInterface $db): ?array
    {
        if ($db->getDriverName() !== 'pgsql') {
            return null;
        }
        $row = $db->selectOne("select to_regprocedure('public.audit_logs_partition_status()') is not null as installed");
        if (! (bool) ($row->installed ?? false)) {
            return null;
        }
        $s = $db->selectOne('select months_ahead, default_rows from public.audit_logs_partition_status()');

        return ['months_ahead' => (int) $s->months_ahead, 'default_rows' => min(self::DEFAULT_ROWS_CAP, (int) $s->default_rows)];
    }
}
