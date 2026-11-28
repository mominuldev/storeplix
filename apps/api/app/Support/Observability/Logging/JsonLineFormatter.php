<?php

declare(strict_types=1);

namespace App\Support\Observability\Logging;

use App\Support\Observability\Redactor;
use Monolog\Formatter\JsonFormatter;
use Monolog\LogRecord;

/**
 * PHASE-9A P9A-3: one JSON object per line — `time`, `level`, `message`, `context`, then the Context fields
 * (`request_id`, `tenant_id`, `store_id`, `user_id` | `platform_user_id`, `route`, job fields) at the top level, and
 * `channel`. Exceptions keep their stack trace (normalised by Monolog) and everything passes the Redactor once more
 * after normalisation, so an exception message or trace argument can never carry a secret.
 */
final class JsonLineFormatter extends JsonFormatter
{
    public function __construct()
    {
        parent::__construct(self::BATCH_MODE_NEWLINES, true, true, true);
    }

    public function format(LogRecord $record): string
    {
        $normalized = $this->normalize($record->toArray());
        $normalized = is_array($normalized) ? $normalized : [];
        $line = [
            'time' => $record->datetime->setTimezone(new \DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z'),
            'level' => strtolower($record->level->getName()),
            'message' => $normalized['message'] ?? '',
            'context' => ($normalized['context'] ?? []) === [] ? new \stdClass : $normalized['context'],
        ];
        foreach ((array) ($normalized['extra'] ?? []) as $key => $value) {
            if (! array_key_exists($key, $line)) {
                $line[$key] = $value;
            }
        }
        $line['channel'] = $record->channel;
        $line = Redactor::redact($line);
        if (is_array($line) && $line['context'] === []) {
            $line['context'] = new \stdClass;
        }

        return $this->toJson($line, true)."\n";
    }
}
