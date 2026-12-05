<?php

declare(strict_types=1);

namespace App\Domain\Tenancy\Console;

use App\Domain\Tenancy\Database\AuditPartitions;
use App\Domain\Tenancy\Support\PlatformDb;
use Illuminate\Console\Command;
use Illuminate\Database\QueryException;
use Illuminate\Support\Facades\Log;

/**
 * PHASE-9C §3.2: `audit:ensure-partitions {--months=3}` (1–12), daily on one server. The scheduler's role has no DDL
 * rights, so it calls the SECURITY DEFINER function audit_logs_ensure_partitions() (owner-owned, EXECUTE for
 * storeplix_admin only) on the platform connection. Idempotent.
 *
 * If audit_logs_default holds rows of a month that must be created, the function creates nothing: this command logs the
 * fixed event `audit.partition_default_conflict` and exits non-zero. Nothing is moved or deleted; the fix is the
 * reviewed manual step in the INFRA runbook. No-op on sqlite.
 */
class EnsureAuditPartitions extends Command
{
    public const CONFLICT_EVENT = 'audit.partition_default_conflict';

    protected $signature = 'audit:ensure-partitions {--months=3 : Months ahead of the current one (1–12)}';

    protected $description = 'Create the monthly audit_logs partitions for the current month and the next months';

    public function handle(): int
    {
        $raw = (string) $this->option('months');
        if (preg_match('/^\d{1,2}$/', $raw) !== 1 || (int) $raw < AuditPartitions::MIN_MONTHS || (int) $raw > AuditPartitions::MAX_MONTHS) {
            $this->error('--months must be an integer from '.AuditPartitions::MIN_MONTHS.' to '.AuditPartitions::MAX_MONTHS.'.');

            return self::INVALID;
        }

        $db = PlatformDb::connection(); // cross-tenant: platform maintenance (definer function, no row access)
        if ($db->getDriverName() !== 'pgsql' || ! AuditPartitions::isPartitioned($db)) {
            $this->info('audit_logs is not partitioned on this database (sqlite or not migrated); nothing to do.');

            return self::SUCCESS;
        }

        try {
            $created = (int) $db->transaction(fn () => AuditPartitions::ensure($db, (int) $raw)); // own (sub)transaction: a refusal never poisons an outer one
        } catch (QueryException $e) {
            if (($e->errorInfo[0] ?? $e->getCode()) === AuditPartitions::DEFAULT_CONFLICT) {
                Log::error(self::CONFLICT_EVENT, ['months' => (int) $raw]);
                $this->error('audit_logs_default holds rows of a month that must be created. Nothing was created, moved or deleted: follow the runbook.');

                return self::FAILURE;
            }
            throw $e;
        }

        $this->info($created === 0 ? 'All audit_logs partitions already exist.' : "Created {$created} audit_logs partition(s).");

        return self::SUCCESS;
    }
}
