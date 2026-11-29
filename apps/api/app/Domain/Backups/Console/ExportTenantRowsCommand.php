<?php

declare(strict_types=1);

namespace App\Domain\Backups\Console;

use App\Domain\Backups\Restore\ExportFailed;
use App\Domain\Backups\Restore\RestoreConnection;
use App\Domain\Backups\Restore\RestoreRefused;
use App\Domain\Tenancy\Database\RlsTables;
use Carbon\CarbonImmutable;
use Illuminate\Console\Command;
use Illuminate\Database\ConnectionInterface;
use PDOException;
use Throwable;

/**
 * PHASE-9B §8.4 (P9B-20, S374, S375) `backups:export-tenant-rows {tenant} {--connection=pgsql_restore} {--tables=*}
 * {--target=} {--out=}` — one tenant's rows from a RESTORED copy (never the default connection): one CSV per tenant
 * table (RlsTables::TENANT, ordered so a referenced table comes before the tables that reference it) and
 * `manifest.json` (tenant, target, counts, order, release). The files are private (0600 in a 0700 directory of the
 * current user) and never replace existing ones. NULL is written as `\N` (import with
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
        $umask = umask(0077); // every file is 0600 and every directory 0700 from the moment it exists
        try {
            return $this->export();
        } catch (RestoreRefused|ExportFailed $e) {
            $this->error($e->getMessage());

            return self::FAILURE;
        } finally {
            umask($umask);
        }
    }

    private function export(): int
    {
        $name = (string) $this->option('connection');
        if (($why = RestoreConnection::refusal($name)) !== null) {
            throw new RestoreRefused($why);
        }
        $tenant = strtolower((string) $this->argument('tenant'));
        if (preg_match('/^[0-9a-z]{26}$/', $tenant) !== 1) {
            $this->error('The tenant must be a ULID.');

            return self::FAILURE;
        }
        $target = null;
        if (is_string($this->option('target')) && $this->option('target') !== '') {
            try {
                $target = CarbonImmutable::parse((string) $this->option('target'))->utc()->toIso8601ZuluString();
            } catch (Throwable) {
                throw new ExportFailed('--target must be an ISO-8601 time.');
            }
        }
        try {
            $db = RestoreConnection::open($name);
        } catch (PDOException) {
            throw new ExportFailed('Could not connect to the restored database.');
        }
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
        $out = rtrim($out, '/') ?: '/';
        self::privateDirectory($out);
        $files = [];
        foreach ($order as $i => $table) {
            $files[$table] = sprintf('%s/%03d_%s.csv', $out, $i + 1, $table);
        }
        foreach ([...$files, $out.'/manifest.json'] as $file) {
            if (file_exists($file) || is_link($file)) {
                throw new ExportFailed('Refusing to overwrite '.$file.': use a new directory.');
            }
        }
        $counts = [];
        foreach ($files as $table => $file) {
            $counts[$table] = $this->exportTable($db, $table, $tenant, $file);
        }
        $manifest = [
            'tenant_id' => $tenant,
            'target' => $target,
            'connection' => $name,
            'exported_at' => CarbonImmutable::now()->toIso8601ZuluString(),
            'release' => (string) config('observability.release', 'dev'),
            'order' => $order,
            'counts' => $counts,
            'null_marker' => self::NULL_MARKER,
        ];
        $handle = self::create($out.'/manifest.json');
        self::written(fwrite($handle, (string) json_encode($manifest, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES)), $out.'/manifest.json');
        self::written(fclose($handle), $out.'/manifest.json');
        $this->info('Exported '.array_sum($counts).' rows from '.count($order).' tables to '.$out);

        return self::SUCCESS;
    }

    private function exportTable(ConnectionInterface $db, string $table, string $tenant, string $file): int
    {
        $handle = self::create($file);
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
                self::written(fputcsv($handle, array_keys($row), ',', '"', ''), $file);
                $header = true;
            }
            self::written(fputcsv($handle, array_map(fn ($v) => match (true) {
                $v === null => self::NULL_MARKER,
                is_bool($v) => $v ? 'true' : 'false',
                default => (string) $v,
            }, array_values($row)), ',', '"', ''), $file);
            $count++;
        }
        if (! $header) {
            self::written(fputcsv($handle, $columns, ',', '"', ''), $file);
        }
        self::written(fclose($handle), $file);

        return $count;
    }

    /** Creates the directory (0700), or accepts an existing one only when it is ours, private and not a symlink. */
    private static function privateDirectory(string $dir): void
    {
        clearstatcache();
        if (! file_exists($dir) && ! is_link($dir) && ! @mkdir($dir, 0700, true)) {
            throw new ExportFailed('Could not create '.$dir.'.');
        }
        clearstatcache();
        if (is_link($dir) || ! is_dir($dir)) {
            throw new ExportFailed('Refusing '.$dir.': not a real directory (a symlink or a file).');
        }
        $handle = tmpfile();
        $me = $handle === false ? null : (fstat($handle)['uid'] ?? null); // the effective user, without ext-posix
        if ($me === null || fileowner($dir) !== $me) {
            throw new ExportFailed('Refusing '.$dir.': it belongs to another user.');
        }
        if ((fileperms($dir) & 0077) !== 0) {
            throw new ExportFailed('Refusing '.$dir.': group or others can open it (chmod 700 it first).');
        }
    }

    /** @return resource a new file (never an existing one, never through a symlink) */
    private static function create(string $file)
    {
        $handle = @fopen($file, 'x');

        return $handle !== false ? $handle : throw new ExportFailed('Could not create '.$file.' (it must not exist yet).');
    }

    private static function written(int|bool $result, string $file): void
    {
        if ($result === false) {
            throw new ExportFailed('Could not write '.$file.'.');
        }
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
