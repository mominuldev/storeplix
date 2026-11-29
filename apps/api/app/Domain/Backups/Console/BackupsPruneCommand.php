<?php

declare(strict_types=1);

namespace App\Domain\Backups\Console;

use App\Domain\Backups\BackupsDb;
use Carbon\CarbonImmutable;
use Illuminate\Console\Command;

/**
 * PHASE-9B §8.3 `backups:prune` (daily 04:05 UTC): deletes `archive_check` runs older than 90 days and status
 * snapshots older than 7 days, on the platform connection (the app role has no DELETE). Full / differential / expire
 * runs and restore drills are kept.
 */
class BackupsPruneCommand extends Command
{
    protected $signature = 'backups:prune';

    protected $description = 'Delete old archive-check runs (90 d) and backup status snapshots (7 d)';

    public function handle(): int
    {
        $now = CarbonImmutable::now();
        $db = BackupsDb::connection();
        $checks = $db->table('backup_runs')->where('kind', 'archive_check')
            ->where('finished_at', '<', $now->subDays((int) config('backups.prune.archive_check_days', 90)))->delete();
        $snapshots = $db->table('backup_status_reports')
            ->where('reported_at', '<', $now->subDays((int) config('backups.prune.status_days', 7)))->delete();
        $this->info("Pruned {$checks} archive check run(s) and {$snapshots} status snapshot(s).");

        return self::SUCCESS;
    }
}
