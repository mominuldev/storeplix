<?php

declare(strict_types=1);

namespace App\Domain\Observability\Console;

use App\Domain\Observability\Health\Rollup;
use Illuminate\Console\Command;

/** PHASE-9A P9A-20 `health:rollup` (every 5 minutes): 5-minute samples, backfilling up to 1 h. */
class HealthRollupCommand extends Command
{
    protected $signature = 'health:rollup';

    protected $description = 'Write 5-minute health samples from the minute states';

    public function handle(Rollup $rollup): int
    {
        $this->info($rollup->run().' bucket(s) written.');

        return self::SUCCESS;
    }
}
