<?php

declare(strict_types=1);

namespace App\Domain\Backups\Console;

use App\Domain\Backups\Restore\RestoreConnection;
use App\Domain\Backups\Restore\RestoreRefused;
use App\Domain\Backups\Restore\RestoreVerifier;
use Carbon\CarbonImmutable;
use Illuminate\Console\Command;
use Illuminate\Support\Facades\DB;
use Throwable;

/**
 * PHASE-9B §8.2 (P9B-15, S374) `backups:verify-restore {--connection=pgsql_restore} {--target=} {--compare-connection=}
 * {--json}` — run by restore-drill.sh against the scratch copy. Refuses the production database (by
 * configuration and by a live check of the servers, RestoreConnection); the
 * session is read-only with a 60 s statement timeout. Prints the checks (`--json`: `{passed, checks}` on stdout) and
 * exits 1 when any check failed. `api_boots` and `within_rto` come from the script and the API.
 */
class VerifyRestoreCommand extends Command
{
    protected $signature = 'backups:verify-restore {--connection=pgsql_restore : the restored scratch copy} {--target= : the PITR target time (ISO-8601)}
        {--compare-connection= : source connection for row counts (counts only)} {--json : JSON on stdout}';

    protected $description = 'Verify a restored database copy (restore drill checks)';

    public function handle(): int
    {
        $name = (string) $this->option('connection');
        if (($why = RestoreConnection::refusal($name)) !== null) {
            $this->error($why);

            return self::FAILURE;
        }
        if (RestoreConnection::driver($name) !== 'pgsql') {
            $this->error('backups:verify-restore needs a PostgreSQL connection.');

            return self::FAILURE;
        }
        $target = null;
        if (is_string($this->option('target')) && $this->option('target') !== '') {
            try {
                $target = CarbonImmutable::parse((string) $this->option('target'))->utc();
            } catch (Throwable) {
                $this->error('--target must be an ISO-8601 time.');

                return self::FAILURE;
            }
        }
        $compare = is_string($this->option('compare-connection')) && $this->option('compare-connection') !== ''
            ? (string) $this->option('compare-connection') : null;

        try {
            $db = RestoreConnection::open($name, RestoreVerifier::SESSION, $compare);
            $verifier = new RestoreVerifier($db, $target, $compare !== null ? DB::connection($compare) : null);
            $verifier->prepare();
        } catch (RestoreRefused $e) {
            $this->error($e->getMessage());

            return self::FAILURE;
        } catch (Throwable) {
            $this->error('Could not connect to the restored database.');

            return self::FAILURE;
        }
        $checks = $verifier->run();
        $passed = ! in_array(false, array_column($checks, 'passed'), true);

        if ($this->option('json')) {
            $this->line((string) json_encode(['passed' => $passed, 'checks' => $checks], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
        } else {
            $this->table(['Check', 'Result', 'Detail'], array_map(fn (array $c) => [$c['key'], $c['passed'] ? 'pass' : 'FAIL', $c['detail'] ?? ''], $checks));
            $this->line($passed ? 'All checks passed.' : 'Some checks failed.');
        }

        return $passed ? self::SUCCESS : self::FAILURE;
    }
}
