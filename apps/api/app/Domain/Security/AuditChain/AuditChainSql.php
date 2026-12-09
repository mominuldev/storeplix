<?php

declare(strict_types=1);

namespace App\Domain\Security\AuditChain;

use App\Domain\Tenancy\Database\RlsPolicies;
use Illuminate\Database\ConnectionInterface;

/**
 * PHASE-9D §4.1 – §4.4 SQL side of the hash chain (Postgres only; callers check the driver). Run as the schema owner
 * (the migration): the owner owns the definer function and the trigger function.
 *
 * - `audit_logs_canon_field(text)`: f(NULL) = '-1:', f(v) = octet_length(v) || ':' || v.
 * - `audit_logs_hash_v1(...)`: canonical form v1 (§4.2), sha256 hex. Pinned with the PHP twin (AuditCanonical) by the
 *   golden vectors in tests/Fixtures/audit-chain-v1.json.
 * - `audit_logs_seal(p_limit)`: SECURITY DEFINER, fixed search_path, 1–5000 checked, single runner
 *   (pg_try_advisory_xact_lock; a second caller returns 0), per chain in (created_at, id) order; EXECUTE for
 *   storeplix_admin only.
 * - `audit_logs_guard()`: BEFORE UPDATE OR DELETE FOR EACH ROW on the parent (cloned onto every partition, also the ones
 *   audit_logs_ensure_partitions creates later). DELETE → SP902. UPDATE only (a) by the owner filling NULL chain columns
 *   with nothing else changed, or (b) tenant_id → NULL with nothing else changed (the FK's ON DELETE SET NULL).
 */
final class AuditChainSql
{
    /** SQLSTATE raised by the guard. */
    public const GUARD_STATE = 'SP902';

    public const FUNCTIONS = [
        'audit_logs_seal(integer)',
        'audit_logs_hash_v1(smallint, text, bigint, text, text, text, text, text, text, text, text, text, text, text, timestamp without time zone)',
        'audit_logs_canon_field(text)',
        'audit_logs_guard()',
    ];

    public const TRIGGER = 'audit_logs_guard';

    public static function cutoverLiteral(ConnectionInterface $db): ?string
    {
        $row = $db->selectOne("select to_char(cutover_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS') as c from audit_chain_settings where id = 1");

        return $row?->c !== null ? (string) $row->c : null;
    }

    /**
     * The sealer index never covers legacy rows (predicate on the cutover literal) and the chain-order index serves the
     * verifier's per-chain stream.
     */
    public static function installIndexes(ConnectionInterface $db): void
    {
        $cutover = self::cutoverLiteral($db) ?? throw new \RuntimeException('audit_chain_settings has no cutover row');
        $db->statement('CREATE INDEX IF NOT EXISTS audit_logs_unsealed_index ON public.audit_logs (created_at, id) WHERE row_hash IS NULL AND created_at >= '
            .$db->getPdo()->quote($cutover).'::timestamp');
        $db->statement('CREATE INDEX IF NOT EXISTS audit_logs_chain_order_index ON public.audit_logs (chain_key, chain_seq) WHERE chain_seq IS NOT NULL');
    }

    public static function installFunctions(ConnectionInterface $db): void
    {
        $db->statement('DROP FUNCTION IF EXISTS public.audit_logs_seal(integer)');
        $db->statement('DROP FUNCTION IF EXISTS public.'.self::FUNCTIONS[1]);
        $db->statement('DROP FUNCTION IF EXISTS public.audit_logs_canon_field(text)');

        $db->statement(<<<'SQL'
            CREATE FUNCTION public.audit_logs_canon_field(v text)
            RETURNS text
            LANGUAGE sql IMMUTABLE PARALLEL SAFE
            SET search_path = pg_catalog, pg_temp
            AS $fn$
                SELECT CASE WHEN v IS NULL THEN '-1:' ELSE pg_catalog.octet_length(v)::text || ':' || v END
            $fn$
            SQL);

        $db->statement(<<<'SQL'
            CREATE FUNCTION public.audit_logs_hash_v1(
                p_hash_version smallint, p_chain_key text, p_chain_seq bigint, p_prev_hash text, p_id text, p_actor_type text,
                p_actor_id text, p_action text, p_subject_type text, p_subject_id text, p_ip text, p_user_agent text,
                p_request_id text, p_meta text, p_created_at timestamp without time zone)
            RETURNS text
            LANGUAGE sql IMMUTABLE PARALLEL SAFE
            SET search_path = pg_catalog, public, pg_temp
            AS $fn$
                SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
                    'sp-audit-v1' || pg_catalog.chr(10)
                    || public.audit_logs_canon_field(p_hash_version::text)
                    || public.audit_logs_canon_field(p_chain_key)
                    || public.audit_logs_canon_field(p_chain_seq::text)
                    || public.audit_logs_canon_field(p_prev_hash)
                    || public.audit_logs_canon_field(p_id)
                    || public.audit_logs_canon_field(p_actor_type)
                    || public.audit_logs_canon_field(p_actor_id)
                    || public.audit_logs_canon_field(p_action)
                    || public.audit_logs_canon_field(p_subject_type)
                    || public.audit_logs_canon_field(p_subject_id)
                    || public.audit_logs_canon_field(p_ip)
                    || public.audit_logs_canon_field(p_user_agent)
                    || public.audit_logs_canon_field(p_request_id)
                    || public.audit_logs_canon_field(p_meta)
                    || public.audit_logs_canon_field(pg_catalog.to_char(p_created_at, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')),
                    'UTF8')), 'hex')
            $fn$
            SQL);

        // §4.3. The cutover literal is put into the query text so the planner matches the sealer index predicate.
        $db->statement(<<<'SQL'
            CREATE FUNCTION public.audit_logs_seal(p_limit integer)
            RETURNS integer
            LANGUAGE plpgsql
            SECURITY DEFINER
            SET search_path = pg_catalog, public, pg_temp
            SET timezone = 'UTC'
            SET lock_timeout = '5s'
            AS $fn$
            DECLARE
                v_cutover text;
                v_genesis constant text := pg_catalog.repeat('0', 64);
                v_key text;
                v_seq bigint;
                v_prev text;
                v_hash text;
                v_now timestamptz := pg_catalog.clock_timestamp();
                v_sealed integer := 0;
                r record;
            BEGIN
                IF p_limit IS NULL OR p_limit < 1 OR p_limit > 5000 THEN
                    RAISE EXCEPTION 'audit_seal_limit_out_of_range' USING ERRCODE = '22023';
                END IF;
                IF NOT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtext('storeplix.audit_logs_seal')) THEN
                    RETURN 0;
                END IF;
                SELECT pg_catalog.to_char(s.cutover_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') INTO v_cutover
                  FROM public.audit_chain_settings s WHERE s.id = 1;
                IF v_cutover IS NULL THEN
                    RETURN 0;
                END IF;

                FOR r IN EXECUTE pg_catalog.format(
                    'SELECT id, created_at, tenant_id, actor_type, actor_id, action, subject_type, subject_id, ip, user_agent,
                            request_id, meta::text AS meta_text
                       FROM public.audit_logs
                      WHERE row_hash IS NULL AND created_at >= %L::timestamp
                      ORDER BY created_at, id
                      LIMIT %s
                      FOR UPDATE', v_cutover, p_limit)
                LOOP
                    v_key := COALESCE(r.tenant_id::text, 'platform');
                    INSERT INTO public.audit_chain_heads (chain_key, seq, hash, updated_at)
                    VALUES (v_key, 0, v_genesis, v_now)
                    ON CONFLICT (chain_key) DO NOTHING;
                    SELECT h.seq, h.hash INTO v_seq, v_prev FROM public.audit_chain_heads h WHERE h.chain_key = v_key FOR UPDATE;
                    v_seq := v_seq + 1;
                    v_hash := public.audit_logs_hash_v1(1::smallint, v_key, v_seq, v_prev::text, r.id::text, r.actor_type::text,
                        r.actor_id::text, r.action::text, r.subject_type::text, r.subject_id::text, r.ip::text, r.user_agent::text,
                        r.request_id::text, r.meta_text, r.created_at);
                    UPDATE public.audit_logs
                       SET chain_key = v_key, chain_seq = v_seq, prev_hash = v_prev, row_hash = v_hash, hash_version = 1,
                           sealed_at = v_now
                     WHERE id = r.id AND created_at = r.created_at;
                    UPDATE public.audit_chain_heads
                       SET seq = v_seq, hash = v_hash, sealed_through_created_at = r.created_at AT TIME ZONE 'UTC', updated_at = v_now
                     WHERE chain_key = v_key;
                    v_sealed := v_sealed + 1;
                END LOOP;

                RETURN v_sealed;
            END
            $fn$
            SQL);

        foreach (['audit_logs_seal(integer)', self::FUNCTIONS[1], 'audit_logs_canon_field(text)'] as $signature) {
            $db->statement("REVOKE ALL ON FUNCTION public.{$signature} FROM PUBLIC");
        }
        if (RlsPolicies::roleExists($db, RlsPolicies::ADMIN_ROLE)) {
            $db->statement('GRANT EXECUTE ON FUNCTION public.audit_logs_seal(integer) TO '.RlsPolicies::ADMIN_ROLE);
        }
    }

    public static function installGuard(ConnectionInterface $db): void
    {
        $db->statement('DROP TRIGGER IF EXISTS '.self::TRIGGER.' ON public.audit_logs');
        $db->statement('DROP FUNCTION IF EXISTS public.audit_logs_guard()');
        $db->statement(<<<'SQL'
            CREATE FUNCTION public.audit_logs_guard()
            RETURNS trigger
            LANGUAGE plpgsql
            SET search_path = pg_catalog, public, pg_temp
            AS $fn$
            DECLARE
                v_owner name;
                v_chain constant text[] := ARRAY['chain_key', 'chain_seq', 'prev_hash', 'row_hash', 'hash_version', 'sealed_at'];
            BEGIN
                IF TG_OP = 'DELETE' THEN
                    RAISE EXCEPTION 'audit_logs is append-only' USING ERRCODE = 'SP902';
                END IF;
                -- (b) the tenant FK's ON DELETE SET NULL: tenant_id → NULL and nothing else.
                IF OLD.tenant_id IS NOT NULL AND NEW.tenant_id IS NULL
                   AND (pg_catalog.to_jsonb(NEW) - 'tenant_id') = (pg_catalog.to_jsonb(OLD) - 'tenant_id')
                   AND NEW.meta::text IS NOT DISTINCT FROM OLD.meta::text THEN
                    RETURN NEW;
                END IF;
                -- (a) the sealer (audit_logs_seal runs as the owner): NULL chain columns filled once, nothing else changes,
                --     and only on rows from the cutover on (legacy rows are never chained).
                SELECT pg_catalog.pg_get_userbyid(c.relowner) INTO v_owner FROM pg_catalog.pg_class c WHERE c.oid = 'public.audit_logs'::regclass;
                IF current_user = v_owner
                   AND OLD.created_at >= (SELECT s.cutover_at AT TIME ZONE 'UTC' FROM public.audit_chain_settings s WHERE s.id = 1)
                   AND OLD.row_hash IS NULL AND OLD.chain_key IS NULL AND OLD.chain_seq IS NULL AND OLD.prev_hash IS NULL
                   AND OLD.hash_version IS NULL AND OLD.sealed_at IS NULL AND NEW.row_hash IS NOT NULL
                   AND (pg_catalog.to_jsonb(NEW) - v_chain) = (pg_catalog.to_jsonb(OLD) - v_chain)
                   AND NEW.meta::text IS NOT DISTINCT FROM OLD.meta::text THEN
                    RETURN NEW;
                END IF;
                RAISE EXCEPTION 'audit_logs is append-only' USING ERRCODE = 'SP902';
            END
            $fn$
            SQL);
        $db->statement('REVOKE ALL ON FUNCTION public.audit_logs_guard() FROM PUBLIC');
        $db->statement('CREATE TRIGGER '.self::TRIGGER.' BEFORE UPDATE OR DELETE ON public.audit_logs FOR EACH ROW EXECUTE FUNCTION public.audit_logs_guard()');

        // P9D-18: append-only for every login role (the app role only ever had SELECT, INSERT).
        foreach ([RlsPolicies::ADMIN_ROLE, RlsPolicies::APP_ROLE] as $role) {
            if (RlsPolicies::roleExists($db, $role)) {
                $db->statement("REVOKE UPDATE, DELETE, TRUNCATE ON public.audit_logs FROM {$role}");
            }
        }
    }

    /**
     * §4.1 [P]: no privilege for the app role; the admin role (scheduler, admin API, console) gets only what it needs.
     * Heads and settings are written only by the sealer (owner) and the migration.
     *
     * @param  list<string>  $tables
     */
    public static function applyGrants(ConnectionInterface $db, array $tables): void
    {
        $admin = [
            'audit_chain_settings' => 'SELECT',
            'audit_chain_heads' => 'SELECT',
            'audit_chain_checkpoints' => 'SELECT, INSERT',
            'audit_chain_anchors' => 'SELECT, INSERT',
            'audit_chain_verifications' => 'SELECT, INSERT, UPDATE',
        ];
        foreach ($tables as $table) {
            $db->statement("REVOKE ALL ON public.{$table} FROM PUBLIC");
            if (RlsPolicies::roleExists($db, RlsPolicies::APP_ROLE)) {
                $db->statement("REVOKE ALL ON public.{$table} FROM ".RlsPolicies::APP_ROLE);
            }
            if (RlsPolicies::roleExists($db, RlsPolicies::ADMIN_ROLE) && isset($admin[$table])) {
                $db->statement("REVOKE ALL ON public.{$table} FROM ".RlsPolicies::ADMIN_ROLE);
                $db->statement("GRANT {$admin[$table]} ON public.{$table} TO ".RlsPolicies::ADMIN_ROLE);
            }
        }
        if (RlsPolicies::roleExists($db, RlsPolicies::APP_ROLE)) {
            $db->statement('REVOKE ALL ON SEQUENCE public.audit_chain_verifications_number_seq FROM '.RlsPolicies::APP_ROLE);
        }
        if (RlsPolicies::roleExists($db, RlsPolicies::ADMIN_ROLE)) {
            $db->statement('GRANT USAGE, SELECT ON SEQUENCE public.audit_chain_verifications_number_seq TO '.RlsPolicies::ADMIN_ROLE);
        }
    }

    public static function uninstall(ConnectionInterface $db): void
    {
        $db->statement('DROP TRIGGER IF EXISTS '.self::TRIGGER.' ON public.audit_logs');
        foreach (self::FUNCTIONS as $signature) {
            $db->statement("DROP FUNCTION IF EXISTS public.{$signature}");
        }
        $db->statement('DROP INDEX IF EXISTS public.audit_logs_unsealed_index');
        $db->statement('DROP INDEX IF EXISTS public.audit_logs_chain_order_index');
    }
}
