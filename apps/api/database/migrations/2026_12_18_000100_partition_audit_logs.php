<?php

use App\Domain\Tenancy\Database\AuditPartitions;
use App\Domain\Tenancy\Database\RlsPolicies;
use Illuminate\Database\ConnectionInterface;
use Illuminate\Database\Migrations\Migration;
use Illuminate\Support\Facades\DB;

/**
 * PHASE-9C §3.1 (P9C-3 – P9C-5): `audit_logs` becomes PARTITION BY RANGE (created_at), monthly UTC. Postgres only; a no-op
 * on sqlite (the plain table stays).
 *
 * Atomic, not online (§3.1 step 2): one transaction (Laravel runs Postgres migrations in one), `lock_timeout`
 * (config tenancy.audit_partition_lock_timeout, default 10s) while waiting for locks. Audit WRITES wait from the first
 * step (SHARE lock while the (id, created_at) index is built); reads keep working until the PK swap / rename. From
 * there to COMMIT the table is ACCESS EXCLUSIVE, and that window includes the full-table scan that validates the bound
 * CHECK (it replaces ATTACH's own scan; inside one transaction it cannot run under a weaker lock), then the attach,
 * partitions and grants. Any failure rolls everything back and leaves
 * the old table as it was. Measured lock time: docs/deployment runbook (INFRA) and the Phase 9c API report.
 *
 * 1. the parent is created `LIKE` the live table (exact columns, types, defaults, nullability; created_at keeps its
 *    type), PK (id, created_at), every index under its original name, the tenant FK (SET NULL) and the actor CHECK;
 * 2. the old table is renamed `audit_logs_legacy` (its indexes renamed audit_logs_legacy_*) and attached FROM
 *    (MINVALUE) TO (B), B = the first month boundary after both now and the newest row. Its rows are attached, not
 *    copied; a validated CHECK on the bound lets ATTACH skip its scan, and matching indexes / FK are reused;
 * 3. monthly partitions up to 3 months ahead (audit_logs_ensure_partitions) and `audit_logs_default`;
 * 4. parent: policies (RlsPolicies::enable) and the same grants as the old table (app SELECT, INSERT; admin as before,
 *    i.e. storeplix_admin keeps SELECT, INSERT, UPDATE, DELETE on the parent — the contract allows it; append-only is
 *    enforced for the app role);
 *    every partition: RLS enabled + forced, no policy, REVOKE ALL from storeplix_app, storeplix_admin and PUBLIC.
 *
 * down() (local rollbacks / CI only, forward-only once merged): detaches the legacy table, copies the rows written since
 * into it, and puts it back as the plain table. No row is lost.
 */
return new class extends Migration
{
    private const EXPECTED_INDEXES = [
        'audit_logs_tenant_id_created_at_index', 'audit_logs_subject_type_subject_id_index',
        'audit_logs_tenant_id_action_created_at_index', 'audit_logs_tenant_id_actor_id_created_at_index',
        'audit_logs_action_created_at_index', 'audit_logs_actor_id_created_at_index',
    ];

    public function up(): void
    {
        $db = DB::connection();
        if ($db->getDriverName() !== 'pgsql' || AuditPartitions::isPartitioned($db)) {
            return;
        }

        $db->statement('SET LOCAL lock_timeout = '.$db->getPdo()->quote((string) config('tenancy.audit_partition_lock_timeout', '10s')));
        $db->statement("SET LOCAL timezone = 'UTC'");

        // Writes wait from here; reads go on until the rename below.
        $db->statement('LOCK TABLE public.audit_logs IN SHARE MODE');

        $bound = (string) $db->selectOne("select to_char(date_trunc('month', greatest(now(), coalesce(max(created_at)::timestamptz, now())))
            + interval '1 month', 'YYYY-MM-DD HH24:MI:SS') as b from public.audit_logs")->b;

        $indexes = $this->indexes($db, 'audit_logs');
        $missing = array_diff(self::EXPECTED_INDEXES, array_keys($indexes));
        if ($missing !== []) {
            throw new RuntimeException('audit_logs is missing expected indexes: '.implode(', ', $missing));
        }
        $fks = $db->select("select conname, pg_get_constraintdef(oid) as def from pg_constraint
            where conrelid = 'public.audit_logs'::regclass and contype = 'f' order by conname");
        $acl = $this->grants($db, 'audit_logs');

        // The PK must contain the partition key: build the (id, created_at) unique index first (SHARE lock only).
        $db->statement('CREATE UNIQUE INDEX audit_logs_legacy_pkey_new ON public.audit_logs (id, created_at)');

        // ACCESS EXCLUSIVE from here on.
        $db->statement('ALTER TABLE public.audit_logs DROP CONSTRAINT audit_logs_pkey, ADD CONSTRAINT audit_logs_legacy_pkey PRIMARY KEY USING INDEX audit_logs_legacy_pkey_new');
        $db->statement('ALTER TABLE public.audit_logs RENAME TO audit_logs_legacy');
        foreach (array_keys($indexes) as $name) {
            $db->statement(sprintf('ALTER INDEX public.%s RENAME TO %s', $this->ident($name), $this->ident($this->legacyName($name))));
        }

        $db->statement('CREATE TABLE public.audit_logs (LIKE public.audit_logs_legacy INCLUDING DEFAULTS INCLUDING CONSTRAINTS INCLUDING STORAGE INCLUDING COMMENTS) PARTITION BY RANGE (created_at)');
        $db->statement('ALTER TABLE public.audit_logs ADD CONSTRAINT audit_logs_pkey PRIMARY KEY (id, created_at)');
        foreach ($indexes as $def) {
            $db->statement($def); // CREATE INDEX audit_logs_… ON public.audit_logs USING … (captured before the rename)
        }
        foreach ($fks as $fk) {
            $db->statement(sprintf('ALTER TABLE public.audit_logs ADD CONSTRAINT %s %s', $this->ident((string) $fk->conname), $fk->def));
        }

        // A validated CHECK that implies the partition bound: ATTACH then skips its own scan.
        $db->statement(sprintf('ALTER TABLE public.audit_logs_legacy ADD CONSTRAINT audit_logs_legacy_bound CHECK (created_at < %s)', $db->getPdo()->quote($bound)));
        $db->statement(sprintf('ALTER TABLE public.audit_logs ATTACH PARTITION public.audit_logs_legacy FOR VALUES FROM (MINVALUE) TO (%s)', $db->getPdo()->quote($bound)));
        $db->statement('ALTER TABLE public.audit_logs_legacy DROP CONSTRAINT audit_logs_legacy_bound');

        $db->statement('CREATE TABLE public.audit_logs_default PARTITION OF public.audit_logs DEFAULT');

        AuditPartitions::installFunctions($db);
        AuditPartitions::ensure($db, 3);

        // Parent: policies + exactly the old table's grants. Partitions: P9C-5.
        RlsPolicies::enable($db, 'audit_logs');
        $this->applyGrants($db, 'audit_logs', $acl);
        AuditPartitions::secureAll($db);
    }

    public function down(): void
    {
        $db = DB::connection();
        if ($db->getDriverName() !== 'pgsql' || ! AuditPartitions::isPartitioned($db)) {
            return;
        }

        $db->statement('SET LOCAL lock_timeout = '.$db->getPdo()->quote((string) config('tenancy.audit_partition_lock_timeout', '10s')));
        $db->statement('LOCK TABLE public.audit_logs IN ACCESS EXCLUSIVE MODE');
        $acl = $this->grants($db, 'audit_logs');
        $columns = implode(', ', array_map(fn ($r) => $this->ident((string) $r->attname), $db->select(
            "select attname from pg_attribute where attrelid = 'public.audit_logs'::regclass and attnum > 0 and not attisdropped order by attnum"
        )));

        // Keep every row: the rows written since up() move into the legacy table, which becomes the plain table again.
        $db->statement('ALTER TABLE public.audit_logs DETACH PARTITION public.audit_logs_legacy');
        $db->statement("INSERT INTO public.audit_logs_legacy ({$columns}) SELECT {$columns} FROM public.audit_logs");
        $db->statement('DROP TABLE public.audit_logs');
        foreach (AuditPartitions::FUNCTIONS as $signature) {
            $db->statement("DROP FUNCTION IF EXISTS public.{$signature}");
        }

        $db->statement('ALTER TABLE public.audit_logs_legacy RENAME TO audit_logs');
        foreach (array_keys($this->indexes($db, 'audit_logs')) as $name) {
            if (str_starts_with($name, 'audit_logs_legacy_')) {
                $db->statement(sprintf('ALTER INDEX public.%s RENAME TO %s', $this->ident($name), $this->ident('audit_logs_'.substr($name, strlen('audit_logs_legacy_')))));
            }
        }
        $db->statement('ALTER TABLE public.audit_logs DROP CONSTRAINT audit_logs_legacy_pkey');
        $db->statement('ALTER TABLE public.audit_logs ADD CONSTRAINT audit_logs_pkey PRIMARY KEY (id)');
        RlsPolicies::enable($db, 'audit_logs');
        $this->applyGrants($db, 'audit_logs', $acl);
    }

    /** @return array<string, string> name => CREATE INDEX statement, for every index that does not back a constraint */
    private function indexes(ConnectionInterface $db, string $table): array
    {
        $out = [];
        foreach ($db->select("select i.relname, pg_get_indexdef(i.oid) as def from pg_index x
            join pg_class i on i.oid = x.indexrelid
            where x.indrelid = ('public.'||?)::regclass
              and not exists (select 1 from pg_constraint c where c.conindid = i.oid)
            order by i.relname", [$table]) as $r) {
            $out[(string) $r->relname] = (string) $r->def;
        }

        return $out;
    }

    /** @return list<array{0: string, 1: string}> [grantee (role name or PUBLIC), privilege] except the owner's own */
    private function grants(ConnectionInterface $db, string $table): array
    {
        return array_map(fn ($r) => [(string) $r->grantee, (string) $r->privilege_type], $db->select(
            "select case when a.grantee = 0 then 'PUBLIC' else r.rolname end as grantee, a.privilege_type
               from pg_class c, aclexplode(c.relacl) a left join pg_roles r on r.oid = a.grantee
              where c.oid = ('public.'||?)::regclass and a.grantee <> c.relowner
              order by 1, 2", [$table]));
    }

    /** @param list<array{0: string, 1: string}> $acl */
    private function applyGrants(ConnectionInterface $db, string $table, array $acl): void
    {
        $db->statement("REVOKE ALL ON TABLE public.{$table} FROM PUBLIC");
        foreach ([RlsPolicies::APP_ROLE, RlsPolicies::ADMIN_ROLE] as $role) {
            if (RlsPolicies::roleExists($db, $role)) {
                $db->statement("REVOKE ALL ON TABLE public.{$table} FROM {$role}");
            }
        }
        foreach ($acl as [$grantee, $privilege]) {
            $db->statement(sprintf('GRANT %s ON TABLE public.%s TO %s', $privilege, $table, $grantee === 'PUBLIC' ? 'PUBLIC' : $this->ident($grantee)));
        }
    }

    private function legacyName(string $name): string
    {
        return str_starts_with($name, 'audit_logs_') ? 'audit_logs_legacy_'.substr($name, strlen('audit_logs_')) : 'audit_logs_legacy_'.$name;
    }

    private function ident(string $name): string
    {
        return '"'.str_replace('"', '""', $name).'"';
    }
};
