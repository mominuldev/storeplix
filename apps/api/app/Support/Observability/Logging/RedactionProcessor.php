<?php

declare(strict_types=1);

namespace App\Support\Observability\Logging;

use App\Support\Observability\Redactor;
use Monolog\LogRecord;
use Monolog\Processor\ProcessorInterface;

/** PHASE-9A P9A-8 / S350: message, context and extra of every record through the Redactor. */
final class RedactionProcessor implements ProcessorInterface
{
    public function __invoke(LogRecord $record): LogRecord
    {
        /** @var array<mixed> $context */
        $context = Redactor::redact($record->context, 0, true);
        /** @var array<mixed> $extra */
        $extra = Redactor::redact($record->extra, 0, true);

        return $record->with(message: Redactor::redactText($record->message), context: $context, extra: $extra);
    }
}
