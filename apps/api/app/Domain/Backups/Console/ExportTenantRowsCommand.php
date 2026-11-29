<?php

declare(strict_types=1);

namespace App\Domain\Backups\Console;

use App\Domain\Backups\Restore\RestoreConnection;
use App\Domain\Tenancy\Database\RlsTables;
use Carbon\CarbonImmutable;
use Illuminate\Console\Command;
use Illuminate\Database\ConnectionInterface;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\File;

/**
 * PHASE-9B §8.4 (P9B-20, S374, S375) `backups:export-tenant-rows {tenant} {--connection=pgsql_restore} {--tables=*}
 * {--target=} {--out=}` — one tenant's rows from a RESTORED copy (never the default connection): one CSV per tenant
 * table (RlsTables::TENANT, ordered so a referenced table comes before the tables that reference it) and
 * `manifest.json` (tenant, target, counts, order, release). NULL is written as `\N` (import with
 * `COPY … WITH (FORMAT csv, HEADER, NULL '\N')`). Staff then import into a `recovery_<ticket>` schema and reconcile by
 * hand, two people (BACKUP-RESTORE.md), and record it with `backups:record-tenant-recovery`.
 */
class ExportTenantRowsCommand extends Command
{
    public const NULL_MARKER = '\\N';

    protected $signature = 'backups:export-tenant-rows {tenant : tenant id (ULID)} {--connection=pgsql_restore : the restored scratch copy}
        {--tables=* : limit to these tenant tables} {--target= : the PITR target time of the copy (manifest only)} {--out= : output directory}';

    protected $description = "Export one tenant's rows from a restored database copy (CSV per table + manifest)";

    public function handle(): int
    {
        $name = (string) $this->option('connection');
        if (($why = RestoreConnection::refusal($name)) !== null) {
            $this->error($why);

            return self::FAILURE;
        }
        $tenant = strtolower((string) $this->argument('tenant'));
        if (preg_match('/^[0-9a-z]{26}$/', $tenant) !== 1) {
            $this->error('The tenant must be a ULID.');

            return self::FAILURE;
        }
        $db = DB::connection($name);
        // cross-tenant: tenant recovery export (a restored scratch copy, one tenant's rows only)
        if (! $db->table('tenants')->where('id', $tenant)->exists()) {
            $this->error('No such tenant in the restored copy.');

            return self::FAILURE;
        }
        $requested = array_values(array_filter((array) $this->option('tables'), fn ($t) => is_string($t) && $t !== ''));
        $unknown = array_values(array_diff($requested, RlsTables::TENANT));
        if ($unknown !== []) {
            $this->error('Not a tenant table: '.implode(', ', $unknown));

            return self::FAILURE;
        }
        $existing = self::tables($db);
        $tables = array_values(array_filter(RlsTables::TENANT, fn (string $t) => ($requested === [] || in_array($t, $requested, true)) && in_array($t, $existing, true)));
        $order = self::order($db, $tables);

        $out = (string) ($this->option('out') ?: storage_path('app/tenant-recovery/'.$tenant.'-'.CarbonImmutable::now()->format('Ymd-His')));
        File::ensureDirectoryExists($out, 0700);
        $counts = [];
        foreach ($order as $i => $table) {
            $counts[$table] = $this->exportTable($db, $table, $tenant, sprintf('%s/%03d_%s.csv', rtrim($out, '/'), $i + 1, $table));
        }
        $manifest = [
            'tenant_id' => $tenant,
            'target' => is_string($this->option('target')) && $this->option('target') !== '' ? CarbonImmutable::parse((string) $this->option('target'))->utc()->toIso8601ZuluString() : null,
            'connection' => $name,
            'exported_at' => CarbonImmutable::now()->toIso8601ZuluString(),
            'release' => (string) config('observability.release', 'dev'),
            'order' => $order,
            'counts' => $counts,
            'null_marker' => self::NULL_MARKER,
        ];
        File::put(rtrim($out, '/').'/manifest.json', (string) json_encode($manifest, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES));
        $this->info('Exported '.array_sum($counts).' rows from '.count($order).' tables to '.$out);

        return self::SUCCESS;
    }

    private function exportTable(ConnectionInterface $db, string $table, string $tenant, string $file): int
    {
        $handle = fopen($file, 'w');
        $count = 0;
        $header = false;
        // cross-tenant: tenant recovery export — filtered to the one tenant
        $query = $db->table($table)->where('tenant_id', $tenant);
        $columns = self::columns($db, $table);
        if (in_array('id', $columns, true)) {
            $query->orderBy('id');
        }
        foreach ($query->cursor() as $row) {
            $row = (array) $row;
            if (! $header) {
                fputcsv($handle, array_keys($row), ',', '"', '');
                $header = true;
            }
            fputcsv($handle, array_map(fn ($v) => match (true) {
                $v === null => self::NULL_MARKER,
                is_bool($v) => $v ? 'true' : 'false',
                default => (string) $v,
            }, array_values($row)), ',', '"', '');
            $count++;
        }
        if (! $header) {
            fputcsv($handle, $columns, ',', '"', '');
        }
        fclose($handle);

        return $count;
    }

    /** @return list<string> */
    private static function tables(ConnectionInterface $db): array
    {
        if ($db->getDriverName() === 'pgsql') {
            return array_map(fn ($r) => (string) $r->tablename, $db->select('select tablename from pg_tables where schemaname = current_schema()'));
        }

        return array_map(fn ($r) => (string) $r->name, $db->select("select name from sqlite_master where type = 'table'"));
    }

    /** @return list<string> */
    private static function columns(ConnectionInterface $db, string $table): array
    {
        return array_values(array_map('strval', $db->getSchemaBuilder()->getColumnListing($table)));
    }

    /**
     * Referenced tables first (FK dependencies inside the set; ties and cycles keep RlsTables::TENANT order).
     *
     * @param  list<string>  $tables
     * @return list<string>
     */
    public static function order(ConnectionInterface $db, array $tables): array
    {
        $deps = array_fill_keys($tables, []);
        if ($db->getDriverName() === 'pgsql') {
            $rows = $db->select("select c.conrelid::regclass::text as child, c.confrelid::regclass::text as parent from pg_constraint c
                join pg_namespace n on n.oid = c.connamespace where c.contype = 'f' and n.nspname = current_schema()");
            foreach ($rows as $r) {
                $child = trim((string) $r->child, '"');
                $parent = trim((string) $r->parent, '"');
                if (isset($deps[$child]) && isset($deps[$parent]) && $child !== $parent) {
                    $deps[$child][$parent] = true;
                }
            }
        } else {
            foreach ($tables as $t) {
                foreach ($db->select('select "table" as parent from pragma_foreign_key_list(?)', [$t]) as $r) {
                    $parent = (string) $r->parent;
                    if (isset($deps[$parent]) && $parent !== $t) {
                        $deps[$t][$parent] = true;
                    }
                }
            }
        }
        $order = [];
        $done = [];
        while (count($order) < count($tables)) {
            $progress = false;
            foreach ($tables as $t) {
                if (isset($done[$t]) || array_diff_key($deps[$t], $done) !== []) {
                    continue;
                }
                $order[] = $t;
                $done[$t] = true;
                $progress = true;
            }
            if (! $progress) { // a cycle: take the first remaining table
                foreach ($tables as $t) {
                    if (! isset($done[$t])) {
                        $order[] = $t;
                        $done[$t] = true;
                        break;
                    }
                }
            }
        }

        return $order;
    }
}
