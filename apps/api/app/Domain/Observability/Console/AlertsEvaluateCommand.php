<?php

declare(strict_types=1);

namespace App\Domain\Observability\Console;

use App\Domain\Observability\Alerts\AlertEvaluator;
use Illuminate\Console\Command;

/** PHASE-9A §6.2 `alerts:evaluate` (every minute, after health:check; onOneServer, withoutOverlapping). */
class AlertsEvaluateCommand extends Command
{
    protected $signature = 'alerts:evaluate';

    protected $description = 'Evaluate the alert rules and open or annotate alert incidents';

    public function handle(AlertEvaluator $evaluator): int
    {
        $alerts = $evaluator->run();
        $firing = array_keys(array_filter($alerts, fn (array $a) => $a['state'] === 'firing'));
        $this->info($firing === [] ? 'No rule firing.' : 'Firing: '.implode(', ', $firing));

        return self::SUCCESS;
    }
}
