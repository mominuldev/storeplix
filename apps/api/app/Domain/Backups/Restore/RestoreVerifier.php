<?php

declare(strict_types=1);

namespace App\Domain\Backups\Restore;

use App\Domain\Tenancy\Database\RlsPolicies;
use App\Domain\Tenancy\Database\RlsTables;
use Carbon\CarbonImmutable;
use Illuminate\Database\Connection;
use Illuminate\Database\ConnectionInterface;
use Illuminate\Support\Facades\File;
use Illuminate\Support\Facades\Storage;
use RuntimeException;
use Throwable;

/**
 * PHASE-9B §8.2 (P9B-15): the ten database checks of `backups:verify-restore` against a RESTORED copy (never the
 * production connection — the command refuses that). Each check returns `{key, passed, detail}` with a short,
 * fixed-format detail (no server text). Read-only except `tenant_reads_isolated`, which runs as the app role inside a
 * transaction that is always rolled back. The connection should be the schema owner (BYPASSRLS) of the scratch copy.
 */
class RestoreVerifier
{
    /** Session settings of `backups:verify-restore`, next to read-only. */
    public const SESSION = ['statement_timeout' => '60s'];

    /** Sequences created outside a column (`CREATE SEQUENCE … ` in the migrations) → the column they number. */
    public const OWNER_ROLE = 'storeplix_owner';

    public const STANDALONE_SEQUENCES = [
        'incident_number_seq' => ['incidents', 'number'],
        'restore_drill_number_seq' => ['restore_drills', 'number'],
        'support_ticket_number_seq' => ['support_tickets', 'number'],
    ];

    public function __construct(
        private readonly ConnectionInterface $db,
        private readonly ?CarbonImmutable $target = null,
        private readonly ?ConnectionInterface $compare = null,
    ) {}

    /** Session guards for the command: read-only, 60 s per statement; they survive a reconnect (RestoreConnection). */
    public function prepare(): void
    {
        if (! $this->guarded() && $this->db instanceof Connection) {
            RestoreConnection::readOnly($this->db, self::SESSION);
        }
        if (! $this->guarded()) { // e.g. a pooler that drops the connection options
            throw new RuntimeException('The restore session is not read-only with a statement timeout.');
        }
    }

    private function guarded(): bool
    {
        $now = $this->db->table('pg_settings')->whereIn('name', ['default_transaction_read_only', 'statement_timeout'])->pluck('setting', 'name');

        return $now->get('default_transaction_read_only') === 'on' && (int) $now->get('statement_timeout') === 60000;
    }

    /** @return list<array{key: string, passed: bool, detail: string|null}> */
    public function run(): array
    {
        $out = [];
        foreach (['migrationsCurrent', 'rlsEnabled', 'rolesPresent', 'rowCountsSane', 'latestRowBeforeTarget', 'tenantReadsIsolated',
            'foreignKeysValid', 'sequencesAhead', 'extensionsPresent', 'mediaReferencesResolve'] as $method) {
            try {
                $check = $this->{$method}();
            } catch (Throwable) {
                $check = ['key' => self::key($method), 'passed' => false, 'detail' => 'Check could not run'];
            }
            if ($check !== null) {
                $out[] = $check;
            }
        }

        return $out;
    }

    private static function key(string $method): string
    {
        return strtolower((string) preg_replace('/(?<!^)[A-Z]/', '_$0', $method));
    }

    /** @return array{key: string, passed: bool, detail: string|null} */
    private static function check(string $key, bool $passed, ?string $detail = null): array
    {
        return ['key' => $key, 'passed' => $passed, 'detail' => $detail !== null ? mb_substr($detail, 0, 200) : null];
    }

    /** 1. The `migrations` table equals the release's migration files. */
    public function migrationsCurrent(): array
    {
        $files = array_map(fn ($f) => pathinfo((string) $f, PATHINFO_FILENAME), File::glob(database_path('migrations/*.php')) ?: []);
        $applied = array_map('strval', $this->db->table('migrations')->pluck('migration')->all());
        $missing = count(array_diff($files, $applied));
        $unknown = count(array_diff($applied, $files));
        $parts = [];
        if ($missing > 0) {
            $parts[] = $missing.' migration'.($missing === 1 ? '' : 's').' not applied';
        }
        if ($unknown > 0) {
            $parts[] = $unknown.' unknown migration'.($unknown === 1 ? '' : 's');
        }

        return self::check('migrations_current', $parts === [], $parts === [] ? count($applied).' migrations applied' : implode(', ', $parts));
    }

    /** 2. Every RLS table has RLS enabled and forced; the app role cannot UPDATE/DELETE audit_logs. */
    public function rlsEnabled(): array
    {
        $rows = $this->db->select("select c.relname, c.relrowsecurity, c.relforcerowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = current_schema() and c.relkind in ('r','p')");
        $by = [];
        foreach ($rows as $r) {
            $by[(string) $r->relname] = (bool) $r->relrowsecurity && (bool) $r->relforcerowsecurity;
        }
        $bad = array_values(array_filter(RlsTables::TENANT, fn (string $t) => ($by[$t] ?? false) !== true));
        if ($bad !== []) {
            return self::check('rls_enabled', false, count($bad).' table'.(count($bad) === 1 ? '' : 's').' without forced RLS ('.implode(', ', array_slice($bad, 0, 5)).')');
        }
        $role = RlsPolicies::APP_ROLE;
        if (! $this->roleExists($role)) {
            return self::check('rls_enabled', false, 'App role missing');
        }
        $priv = $this->db->selectOne("select has_table_privilege(?, 'audit_logs', 'UPDATE') as u, has_table_privilege(?, 'audit_logs', 'DELETE') as d", [$role, $role]);
        if ((bool) $priv->u || (bool) $priv->d) {
            return self::check('rls_enabled', false, 'App role may change audit_logs');
        }
        // PHASE-9C P9C-5 / S380: every partition of a tenant table (pg_inherits) is forced, has no policy, and neither
        // the app nor the admin role (nor PUBLIC) may touch it directly.
        $bad = [];
        foreach ($this->db->select("select c.relname, c.relrowsecurity and c.relforcerowsecurity as forced,
                (select count(*) from pg_policy p where p.polrelid = c.oid) as policies,
                exists (select 1 from aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
                         where a.grantee = 0 or a.grantee in (select oid from pg_roles where rolname in (?, ?))) as granted,
                pp.relname as parent
              from pg_inherits i join pg_class c on c.oid = i.inhrelid join pg_class pp on pp.oid = i.inhparent
              join pg_namespace n on n.oid = c.relnamespace where n.nspname = current_schema() and c.relkind in ('r', 'p')", [$role, RlsPolicies::ADMIN_ROLE]) as $r) {
            if (in_array((string) $r->parent, RlsTables::TENANT, true) && (! (bool) $r->forced || (int) $r->policies > 0 || (bool) $r->granted)) {
                $bad[] = (string) $r->relname;
            }
        }
        if ($bad !== []) {
            return self::check('rls_enabled', false, count($bad).' partition'.(count($bad) === 1 ? '' : 's').' open to direct access ('.implode(', ', array_slice($bad, 0, 5)).')');
        }

        return self::check('rls_enabled', true, count(RlsTables::TENANT).' tables forced');
    }

    /** 3. The three roles exist; the app role is neither superuser nor BYPASSRLS. */
    public function rolesPresent(): array
    {
        $roles = [self::OWNER_ROLE, RlsPolicies::APP_ROLE, RlsPolicies::ADMIN_ROLE];
        $found = $this->db->table('pg_roles')->whereIn('rolname', $roles)->get(['rolname', 'rolsuper', 'rolbypassrls'])->keyBy('rolname');
        $missing = array_values(array_diff($roles, $found->keys()->all()));
        if ($missing !== []) {
            return self::check('roles_present', false, 'Missing: '.implode(', ', $missing));
        }
        $app = $found->get(RlsPolicies::APP_ROLE);
        if ((bool) $app->rolsuper || (bool) $app->rolbypassrls) {
            return self::check('roles_present', false, 'App role bypasses RLS');
        }

        return self::check('roles_present', true, '3 roles');
    }

    /** 4. Core tables are not empty; with a source connection each is ≥ 99.5 % of the source at the target time. */
    public function rowCountsSane(): array
    {
        $tables = (array) config('backups.row_count_tables', []);
        foreach ($tables as $table) {
            $n = (int) $this->db->table($table)->count();
            if ($n === 0) {
                return self::check('row_counts_sane', false, $table.' is empty');
            }
            if ($this->compare !== null) {
                $q = $this->compare->table($table);
                if ($this->target !== null) {
                    $q->where('created_at', '<=', $this->target);
                }
                $source = (int) $q->count();
                if ($source > 0 && $n < $source * 0.995) {
                    return self::check('row_counts_sane', false, $table.' '.(int) round((1 - $n / $source) * 100).'% below source at target time');
                }
            }
        }

        return self::check('row_counts_sane', true, count($tables).' tables'.($this->compare !== null ? ' within 0.5 % of source' : ' not empty'));
    }

    /** 5. No order / audit row newer than the target (+ 60 s); detail = how far before the target the newest order is. Omitted without a target. */
    public function latestRowBeforeTarget(): ?array
    {
        if ($this->target === null) {
            return null;
        }
        $limit = $this->target->addSeconds(60);
        $newestOrder = null;
        foreach (['orders', 'audit_logs'] as $table) {
            $max = $this->db->table($table)->max('created_at');
            if ($max === null) {
                continue;
            }
            $at = CarbonImmutable::parse((string) $max, 'UTC');
            if ($at->gt($limit)) {
                return self::check('latest_row_before_target', false, 'Newest '.($table === 'orders' ? 'order' : 'audit row').' '.self::span($at->getTimestamp() - $this->target->getTimestamp()).' after target');
            }
            if ($table === 'orders') {
                $newestOrder = $at;
            }
        }

        return self::check('latest_row_before_target', true, $newestOrder !== null
            ? 'Newest order '.self::span(max(0, $this->target->getTimestamp() - $newestOrder->getTimestamp())).' before target' : 'No orders');
    }

    /** 6. As the app role with the first tenant's GUC, orders / customers show no other tenant's row; without a GUC, none. Rolled back. */
    public function tenantReadsIsolated(): array
    {
        $tenant = $this->db->table('tenants')->orderBy('created_at')->orderBy('id')->value('id');
        if ($tenant === null) {
            return self::check('tenant_reads_isolated', false, 'No tenant to test');
        }
        if (! $this->roleExists(RlsPolicies::APP_ROLE)) {
            return self::check('tenant_reads_isolated', false, 'App role missing');
        }
        if (! (bool) $this->db->selectOne("select pg_has_role(current_user, ?, 'MEMBER') as m", [RlsPolicies::APP_ROLE])->m) {
            return self::check('tenant_reads_isolated', false, 'Restore user cannot act as the app role');
        }
        $result = null;
        $this->db->beginTransaction();
        try {
            $this->db->statement('SET LOCAL ROLE '.RlsPolicies::APP_ROLE);
            $this->db->statement("select set_config('app.tenant_id', ?, true), set_config('app.user_id', '', true)", [(string) $tenant]);
            foreach (['orders', 'customers'] as $table) {
                $foreign = (int) $this->db->table($table)->where('tenant_id', '<>', $tenant)->count();
                if ($foreign > 0) {
                    $result = self::check('tenant_reads_isolated', false, $table.': '.$foreign.' rows of another tenant visible');
                    break;
                }
            }
            if ($result === null) {
                $this->db->statement("select set_config('app.tenant_id', '', true)");
                foreach (['orders', 'customers'] as $table) {
                    $visible = (int) $this->db->table($table)->count();
                    if ($visible > 0) {
                        $result = self::check('tenant_reads_isolated', false, $table.': '.$visible.' rows visible without a tenant');
                        break;
                    }
                }
            }
        } finally {
            $this->db->rollBack();
        }

        return $result ?? self::check('tenant_reads_isolated', true, 'orders, customers isolated');
    }

    /** 7. No foreign key is NOT VALID. */
    public function foreignKeysValid(): array
    {
        $n = (int) $this->db->selectOne("select count(*) as n from pg_constraint c join pg_namespace s on s.oid = c.connamespace where c.contype = 'f' and not c.convalidated and s.nspname = current_schema()")->n;

        return self::check('foreign_keys_valid', $n === 0, $n === 0 ? 'All foreign keys validated' : $n.' foreign key'.($n === 1 ? '' : 's').' not validated');
    }

    /** 8. Every column-owned (and known standalone) sequence will hand out a value above the column's max. */
    public function sequencesAhead(): array
    {
        $pairs = [];
        $owned = $this->db->select("select s.relname as seq, t.relname as tbl, a.attname as col from pg_class s
            join pg_namespace n on n.oid = s.relnamespace and n.nspname = current_schema()
            join pg_depend d on d.objid = s.oid and d.classid = 'pg_class'::regclass and d.refclassid = 'pg_class'::regclass and d.deptype in ('a','i')
            join pg_class t on t.oid = d.refobjid
            join pg_attribute a on a.attrelid = t.oid and a.attnum = d.refobjsubid
            where s.relkind = 'S'");
        foreach ($owned as $r) {
            $pairs[(string) $r->seq] = [(string) $r->tbl, (string) $r->col];
        }
        $existing = $this->db->table('pg_class')->where('relkind', 'S')->pluck('relname')->map(fn ($v) => (string) $v)->all();
        foreach (self::STANDALONE_SEQUENCES as $seq => $pair) {
            if (in_array($seq, $existing, true)) {
                $pairs[$seq] ??= $pair;
            }
        }
        $behind = [];
        foreach ($pairs as $seq => [$table, $column]) {
            $s = $this->db->selectOne('select last_value, is_called from '.self::ident($seq));
            $next = (int) $s->last_value + ((bool) $s->is_called ? 1 : 0);
            $max = $this->db->table($table)->max($column);
            if ($max !== null && $next <= (int) $max) {
                $behind[] = $seq;
            }
        }

        return self::check('sequences_ahead', $behind === [], $behind === [] ? count($pairs).' sequences ahead' : 'Behind: '.implode(', ', array_slice($behind, 0, 5)));
    }

    /** 9. The extensions the migrations create (config('backups.extensions')). */
    public function extensionsPresent(): array
    {
        $want = array_values((array) config('backups.extensions', []));
        $have = $this->db->table('pg_extension')->pluck('extname')->map(fn ($v) => (string) $v)->all();
        $missing = array_values(array_diff($want, $have));

        return self::check('extensions_present', $missing === [], $missing === [] ? implode(', ', $want) : 'Missing: '.implode(', ', $missing));
    }

    /** 10. The 20 newest media rows (≤ target) exist on their disk (`exists()` only). Omitted without storage credentials. */
    public function mediaReferencesResolve(): ?array
    {
        $disk = (string) config('storeplix.media_disk', 'public');
        $conf = (array) config("filesystems.disks.{$disk}", []);
        if ($conf === [] || (($conf['driver'] ?? null) === 's3' && empty($conf['key']))) {
            return null;
        }
        $q = $this->db->table('media')->orderByDesc('created_at')->orderByDesc('id')->limit(20);
        if ($this->target !== null) {
            $q->where('created_at', '<=', $this->target);
        }
        $rows = $q->get(['disk', 'path']);
        if ($rows->isEmpty()) {
            return self::check('media_references_resolve', true, 'No media rows');
        }
        $missing = 0;
        foreach ($rows as $r) {
            $name = is_string($r->disk) && config("filesystems.disks.{$r->disk}") !== null ? $r->disk : $disk;
            if (! Storage::disk($name)->exists((string) $r->path)) {
                $missing++;
            }
        }

        return self::check('media_references_resolve', $missing === 0, $missing === 0 ? $rows->count().' of '.$rows->count().' files found' : $missing.' of '.$rows->count().' files missing');
    }

    private function roleExists(string $role): bool
    {
        return $this->db->table('pg_roles')->where('rolname', $role)->exists();
    }

    private static function ident(string $name): string
    {
        return '"'.str_replace('"', '""', $name).'"';
    }

    private static function span(int $seconds): string
    {
        $seconds = max(0, $seconds);

        return match (true) {
            $seconds < 120 => $seconds.' s',
            $seconds < 7200 => intdiv($seconds, 60).' min',
            default => intdiv($seconds, 3600).' h',
        };
    }
}
