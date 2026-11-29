<?php

declare(strict_types=1);

namespace App\Domain\Backups;

use Carbon\CarbonImmutable;
use Illuminate\Support\Facades\File;
use RuntimeException;

/**
 * PHASE-9B P9B-23 / S376: the `backups:fake` data flag — a local JSON file holding the scenario and a fake WAL archiver
 * state as offsets from now (so a demo stays fresh). Honoured only outside production; its presence in production
 * refuses to boot (BackupsServiceProvider::assertSafeConfiguration).
 */
final class BackupFakeFlag
{
    public static function path(): string
    {
        return (string) (config('backups.fake_flag_path') ?: storage_path('framework/backups-fake'));
    }

    public static function exists(): bool
    {
        return is_file(self::path());
    }

    /** @param array<string, mixed> $wal archive_mode, last_archived_offset_seconds, failed_count, last_failed_offset_seconds */
    public static function write(string $scenario, array $wal): void
    {
        if (app()->environment('production')) {
            throw new RuntimeException('backups:fake is not allowed in production.');
        }
        File::ensureDirectoryExists(dirname(self::path()));
        File::put(self::path(), (string) json_encode(['scenario' => $scenario, 'wal' => $wal]));
    }

    public static function clear(): void
    {
        File::delete(self::path());
    }

    /**
     * The fake archiver state (same shape as a live pg_stat_archiver read); null in production or without the flag.
     *
     * @return array{archive_mode: string|null, last_archived_at: CarbonImmutable|null, last_archived_wal: string|null, failed_count: int|null, last_failed_at: CarbonImmutable|null, last_failed_wal: string|null}|null
     */
    public static function wal(CarbonImmutable $now): ?array
    {
        if (app()->environment('production') || ! self::exists()) {
            return null;
        }
        $data = json_decode((string) @file_get_contents(self::path()), true);
        $wal = is_array($data) && is_array($data['wal'] ?? null) ? $data['wal'] : null;
        if ($wal === null) {
            return null;
        }
        $at = fn (string $k) => is_numeric($wal[$k] ?? null) ? $now->subSeconds((int) $wal[$k]) : null;

        return [
            'archive_mode' => is_string($wal['archive_mode'] ?? null) ? $wal['archive_mode'] : 'on',
            'last_archived_at' => $at('last_archived_offset_seconds'),
            'last_archived_wal' => is_string($wal['last_archived_wal'] ?? null) ? $wal['last_archived_wal'] : null,
            'failed_count' => is_numeric($wal['failed_count'] ?? null) ? (int) $wal['failed_count'] : null,
            'last_failed_at' => $at('last_failed_offset_seconds'),
            'last_failed_wal' => is_string($wal['last_failed_wal'] ?? null) ? $wal['last_failed_wal'] : null,
        ];
    }
}
