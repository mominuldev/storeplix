<?php

declare(strict_types=1);

namespace App\Domain\Security\Console;

use App\Domain\Security\AuditChain\AuditSealer;
use Illuminate\Console\Command;

/** PHASE-9D §4.3: `audit:seal {--limit=2000}` — every minute on one server; loops until a batch is short (≤ 55 s). */
class SealAuditLogCommand extends Command
{
    protected $signature = 'audit:seal {--limit=2000 : Rows per audit_logs_seal() call (1–5000)}';

    protected $description = 'Seal new audit_logs rows into their hash chains';

    public function handle(AuditSealer $sealer): int
    {
        $raw = (string) $this->option('limit');
        if (preg_match('/^\d{1,4}$/', $raw) !== 1 || (int) $raw < 1 || (int) $raw > 5000) {
            $this->error('--limit must be an integer from 1 to 5000.');

            return self::INVALID;
        }
        if (! AuditSealer::enabled()) {
            $this->warn('AUDIT_CHAIN_ENABLED=false: nothing sealed.');

            return self::SUCCESS;
        }
        $n = $sealer->run((int) $raw);
        $this->info("Sealed {$n} audit row(s).");

        return self::SUCCESS;
    }
}
