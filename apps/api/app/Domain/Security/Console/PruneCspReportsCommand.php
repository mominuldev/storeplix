<?php

declare(strict_types=1);

namespace App\Domain\Security\Console;

use App\Domain\Security\Csp\CspCounter;
use Illuminate\Console\Command;

/** PHASE-9D P9D-5: `security:prune-csp-reports` (daily) deletes CSP group rows older than 30 days. */
class PruneCspReportsCommand extends Command
{
    protected $signature = 'security:prune-csp-reports';

    protected $description = 'Delete CSP report counts older than the retention (30 days)';

    public function handle(CspCounter $counter): int
    {
        $this->info('Pruned '.$counter->prune().' CSP group row(s).');

        return self::SUCCESS;
    }
}
