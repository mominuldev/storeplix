<?php

declare(strict_types=1);

namespace App\Domain\Backups;

use App\Domain\Backups\Console\BackupsFakeCommand;
use App\Domain\Backups\Console\BackupsPruneCommand;
use App\Domain\Backups\Console\ExportTenantRowsCommand;
use App\Domain\Backups\Console\RecordTenantRecoveryCommand;
use App\Domain\Backups\Console\VerifyRestoreCommand;
use Illuminate\Cache\RateLimiting\Limit;
use Illuminate\Contracts\Foundation\Application;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\RateLimiter;
use Illuminate\Support\ServiceProvider;
use RuntimeException;

/**
 * PHASE-9B (ADR 0032): the `backup-report` limiter (60/min per IP), the backups commands, and the production boot
 * refusals (S365, S376): a BACKUP_REPORT_TOKEN shorter than 32 characters, or a `backups:fake` data flag.
 */
final class BackupsServiceProvider extends ServiceProvider
{
    public function boot(): void
    {
        self::assertSafeConfiguration($this->app);
        if ($this->app->runningInConsole()) {
            $this->commands([BackupsFakeCommand::class, VerifyRestoreCommand::class, ExportTenantRowsCommand::class,
                RecordTenantRecoveryCommand::class, BackupsPruneCommand::class]);
        }
        RateLimiter::for('backup-report', fn (Request $r) => Limit::perMinute(60)->by('backup-report:'.$r->ip()));
    }

    public static function assertSafeConfiguration(Application $app): void
    {
        if (! $app->environment('production')) {
            return;
        }
        if (BackupFakeFlag::exists()) {
            throw new RuntimeException('A backups:fake data flag is present; it is not allowed in production.');
        }
        $token = (string) config('backups.report_token', '');
        if ($token !== '' && strlen($token) < 32) {
            throw new RuntimeException('BACKUP_REPORT_TOKEN must be at least 32 characters in production.');
        }
    }
}
