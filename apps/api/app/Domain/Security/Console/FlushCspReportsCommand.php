<?php

declare(strict_types=1);

namespace App\Domain\Security\Console;

use App\Domain\Security\Csp\CspCounter;
use Illuminate\Console\Command;

/** PHASE-9D §2.5: `security:flush-csp-reports` (every 5 min, one server) sets the hourly totals into the table. */
class FlushCspReportsCommand extends Command
{
    protected $signature = 'security:flush-csp-reports {--hours=3 : UTC hours to flush, current hour included (1–48)}';

    protected $description = 'Write the hourly CSP report counts from Redis into csp_violation_counts';

    public function handle(CspCounter $counter): int
    {
        $hours = filter_var($this->option('hours'), FILTER_VALIDATE_INT);
        if ($hours === false || $hours < 1 || $hours > 48) {
            $this->error('--hours must be 1–48.');

            return self::INVALID;
        }
        $this->info('Wrote '.$counter->flush($hours).' CSP group row(s).');

        return self::SUCCESS;
    }
}
