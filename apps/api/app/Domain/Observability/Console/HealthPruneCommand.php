<?php

declare(strict_types=1);

namespace App\Domain\Observability\Console;

use App\Domain\Observability\ObservabilityDb;
use Illuminate\Console\Command;

/** PHASE-9A P9A-14 `health:prune` (daily 03:55 UTC): samples older than 30 days, probe rows not seen for 7 days. */
class HealthPruneCommand extends Command
{
    protected $signature = 'health:prune';

    protected $description = 'Prune old health samples and stale readiness probe rows';

    public function handle(): int
    {
        $samples = ObservabilityDb::connection()->table('health_samples')
            ->where('bucket_start', '<', now()->subDays((int) config('observability.samples_days', 30)))->delete();
        $probes = ObservabilityDb::connection()->table('health_probes')
            ->where('checked_at', '<', now()->subDays((int) config('observability.probes_days', 7)))->delete();
        $this->info("Pruned {$samples} sample(s) and {$probes} probe row(s).");

        return self::SUCCESS;
    }
}
