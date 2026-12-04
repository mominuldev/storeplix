<?php

declare(strict_types=1);

namespace App\Domain\Security;

use App\Domain\Security\Console\FlushCspReportsCommand;
use App\Domain\Security\Console\PentestCleanCommand;
use App\Domain\Security\Console\PentestSeedCommand;
use App\Domain\Security\Console\PruneCspReportsCommand;
use App\Domain\Security\Csp\CspCounter;
use App\Domain\Security\Csp\CspIntake;
use App\Domain\Stores\Services\StorefrontContext;
use App\Support\Observability\Metrics\MetricsRegistry;
use Illuminate\Cache\RateLimiting\Limit;
use Illuminate\Http\Exceptions\ThrottleRequestsException;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\RateLimiter;
use Illuminate\Support\ServiceProvider;

/**
 * PHASE-9D 9d-A (ADR 0034): CSP report intake (limiter `csp-reports`: per client IP + global), the flush / prune
 * commands and the pentest readiness commands. Security headers are a global middleware (bootstrap/app.php).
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
            $this->commands([FlushCspReportsCommand::class, PruneCspReportsCommand::class, PentestSeedCommand::class, PentestCleanCommand::class]);
        }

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
