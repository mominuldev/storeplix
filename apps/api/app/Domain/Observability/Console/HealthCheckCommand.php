<?php

declare(strict_types=1);

namespace App\Domain\Observability\Console;

use App\Domain\Observability\Health\HealthChecker;
use Illuminate\Console\Command;

/** PHASE-9A §5.1 `health:check` (every minute, onOneServer, withoutOverlapping, runInBackground). */
class HealthCheckCommand extends Command
{
    protected $signature = 'health:check';

    protected $description = 'Run the internal health checks and derive provider and queue status';

    public function handle(HealthChecker $checker): int
    {
        $states = $checker->run();
        $bad = array_filter($states, fn (array $s) => in_array($s['status'], ['down', 'degraded'], true));
        $this->info(count($states).' components checked, '.count($bad).' not operational.');

        return self::SUCCESS;
    }
}
