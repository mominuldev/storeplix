<?php

declare(strict_types=1);

namespace App\Domain\Security;

use App\Domain\Security\Console\AnchorAuditChainCommand;
use App\Domain\Security\Console\FindingsImportCommand;
use App\Domain\Security\Console\FlushCspReportsCommand;
use App\Domain\Security\Console\PentestCleanCommand;
use App\Domain\Security\Console\PentestSeedCommand;
use App\Domain\Security\Console\PruneCspReportsCommand;
use App\Domain\Security\Console\PullDependencyAuditCommand;
use App\Domain\Security\Console\ReapAuditVerificationsCommand;
use App\Domain\Security\Console\SealAuditLogCommand;
use App\Domain\Security\Console\SecurityFakeCommand;
use App\Domain\Security\Console\VerifyAuditChainCommand;
use App\Domain\Security\Csp\CspCounter;
use App\Domain\Security\Csp\CspIntake;
use App\Domain\Stores\Services\StorefrontContext;
use App\Support\Observability\Metrics\MetricsRegistry;
use Illuminate\Cache\RateLimiting\Limit;
use Illuminate\Http\Exceptions\ThrottleRequestsException;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\RateLimiter;
use Illuminate\Support\ServiceProvider;

/**
 * PHASE-9D 9d-A (ADR 0034): CSP report intake (limiter `csp-reports`: per client IP + global), the flush / prune
 * commands and the pentest readiness commands. Security headers are a global middleware (bootstrap/app.php).
 * PHASE-9D 9d-B: audit chain commands (seal, anchor, verify, reap), dependency-audit pull, findings import, the dev fake,
 * limiter `audit-export` (5/hour per staff, P9D-26), and the boot log line when AUDIT_CHAIN_ENABLED=false.
 */
final class SecurityServiceProvider extends ServiceProvider
{
    public function register(): void
    {
        $this->app->singleton(CspCounter::class);
        $this->app->singleton(CspIntake::class);
    }

    public function boot(): void
    {
        if ($this->app->runningInConsole()) {
            $this->commands([FlushCspReportsCommand::class, PruneCspReportsCommand::class, PentestSeedCommand::class, PentestCleanCommand::class,
                SealAuditLogCommand::class, AnchorAuditChainCommand::class, VerifyAuditChainCommand::class, ReapAuditVerificationsCommand::class,
                PullDependencyAuditCommand::class, FindingsImportCommand::class, SecurityFakeCommand::class]);
        }

        // §5.3: the emergency switch is logged at boot (once per process).
        static $logged = false;
        if (! (bool) config('audit.chain.enabled', true) && ! $logged && ! $this->app->runningUnitTests()) {
            $logged = true;
            Log::warning('audit.chain_disabled', ['reason' => 'AUDIT_CHAIN_ENABLED=false: audit rows are not sealed or verified']);
        }

        // P9D-26: CSV export, 5 per hour per staff user.
        RateLimiter::for('audit-export', fn (Request $r) => Limit::perHour(max(1, (int) config('audit.export.per_hour', 5)))
            ->by('audit-export:'.(string) ($r->user()?->getAuthIdentifier() ?? $r->ip())));

        // §2.5: 60/min per client IP (storefront: the shopper IP forwarded with a valid key; IPv6 by /64) + 3,000/min
        // global. A refusal is counted as dropped (`rate_limited`) and answered 429 `rate_limited` with retry_after.
        $refused = function (Request $request, array $headers): never {
            app(MetricsRegistry::class)->recordCspDropped('rate_limited');

            throw new ThrottleRequestsException('Too Many Attempts.', null, $headers);
        };
        RateLimiter::for('csp-reports', fn (Request $r) => [
            Limit::perMinute(max(1, (int) config('security.csp.per_ip_per_minute', 60)))
                ->by('csp-reports-ip:'.StorefrontContext::ipKey(StorefrontContext::clientIp($r)))->response($refused),
            Limit::perMinute(max(1, (int) config('security.csp.global_per_minute', 3000)))
                ->by('csp-reports-global')->response($refused),
        ]);
    }
}
