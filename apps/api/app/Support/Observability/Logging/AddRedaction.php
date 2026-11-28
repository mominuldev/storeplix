<?php

declare(strict_types=1);

namespace App\Support\Observability\Logging;

use Illuminate\Log\Logger;
use Monolog\Logger as Monolog;

/** PHASE-9A S350: `tap` for the plain-text channels (single, daily, stderr) — the same redaction as the json channel. */
final class AddRedaction
{
    public function __invoke(Logger $logger): void
    {
        $monolog = $logger->getLogger();
        if ($monolog instanceof Monolog) {
            $monolog->pushProcessor(new RedactionProcessor);
        }
    }
}
