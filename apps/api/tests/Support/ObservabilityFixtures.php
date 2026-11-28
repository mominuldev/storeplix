<?php

declare(strict_types=1);

namespace Tests\Support;

use App\Domain\Observability\Health\HealthState;
use App\Support\Observability\Store\ObservabilityStore;
use Illuminate\Support\Facades\Log;

/**
 * Phase 9a helpers: the observability store (array cache in tests, OBSERVABILITY_STORE=cache), JSON log capture into
 * a temp file through the real `json` channel, and the decoded lines.
 */
trait ObservabilityFixtures
{
    /** @var list<string> */
    private array $obsLogFiles = [];

    protected function obsStore(): ObservabilityStore
    {
        return app(ObservabilityStore::class);
    }

    protected function obsState(): HealthState
    {
        return app(HealthState::class);
    }

    /** Routes every log record through the `json` channel into a temp file; returns its path. */
    protected function captureJsonLog(): string
    {
        $file = (string) tempnam(sys_get_temp_dir(), 'obslog');
        $this->obsLogFiles[] = $file;
        config([
            'logging.default' => 'stack',
            'logging.channels.stack.channels' => ['json'],
            'logging.channels.json.handler_with.stream' => $file,
            'logging.channels.json.level' => 'debug',
        ]);
        foreach (['json', 'stack', 'single'] as $channel) {
            Log::forgetChannel($channel);
        }

        return $file;
    }

    /** @return list<array<string, mixed>> */
    protected function logLines(string $file): array
    {
        $lines = [];
        foreach (preg_split('/\n/', (string) file_get_contents($file)) ?: [] as $raw) {
            if (trim($raw) === '') {
                continue;
            }
            $decoded = json_decode($raw, true);
            $this->assertIsArray($decoded, 'not a JSON line: '.$raw);
            $lines[] = $decoded;
        }

        return $lines;
    }

    /** @return list<array<string, mixed>> */
    protected function linesWithMessage(string $file, string $message): array
    {
        return array_values(array_filter($this->logLines($file), fn (array $l) => ($l['message'] ?? null) === $message));
    }

    protected function tearDownObservabilityFixtures(): void
    {
        foreach ($this->obsLogFiles as $file) {
            @unlink($file);
        }
    }
}
