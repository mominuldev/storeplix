<?php

declare(strict_types=1);

namespace App\Domain\Observability;

use App\Domain\Identity\Models\User;
use App\Domain\Observability\Console\AlertsEvaluateCommand;
use App\Domain\Observability\Console\HealthCheckCommand;
use App\Domain\Observability\Console\HealthFakeCommand;
use App\Domain\Observability\Console\HealthPruneCommand;
use App\Domain\Observability\Console\HealthRollupCommand;
use App\Domain\Observability\Fake\FakeScenarios;
use App\Support\Observability\LogContext;
use App\Support\Observability\Metrics\MetricsRegistry;
use App\Support\Observability\Providers\ProviderCallRecorder;
use App\Support\Observability\Providers\ProviderHostMap;
use App\Support\Observability\Redactor;
use App\Support\Observability\Store\CacheObservabilityStore;
use App\Support\Observability\Store\ObservabilityStore;
use App\Support\Observability\Store\RedisObservabilityStore;
use Illuminate\Auth\Events\Authenticated;
use Illuminate\Cache\RateLimiting\Limit;
use Illuminate\Contracts\Foundation\Application;
use Illuminate\Http\Client\Events\ConnectionFailed;
use Illuminate\Http\Client\Events\ResponseReceived;
use Illuminate\Http\Request;
use Illuminate\Mail\Events\MessageSending;
use Illuminate\Mail\Events\MessageSent;
use Illuminate\Mail\SendQueuedMailable;
use Illuminate\Queue\Events\JobFailed;
use Illuminate\Queue\Events\JobProcessed;
use Illuminate\Queue\Events\JobProcessing;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\Event;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\Queue;
use Illuminate\Support\Facades\RateLimiter;
use Illuminate\Support\ServiceProvider;
use RuntimeException;
use Symfony\Component\Mailer\Exception\TransportExceptionInterface;
use Throwable;

/**
 * PHASE-9A (ADR 0031): the shared observability store, metrics registry and provider host map; passive provider
 * recording (HTTP client + mailer events); job log context and `job.*` lines (P9A-7); the user id in the log context
 * (P9A-5); `pushedAt` on every queue payload (§5.1); limiters `health-ready`, `metrics`, `admin-health`,
 * `admin-incident-write`; the commands; and the production boot refusals (S362, §10.4).
 */
final class ObservabilityServiceProvider extends ServiceProvider
{
    /** Mailers that really deliver (the email provider card); array/log/null are local only. */
    private const SENDING_MAILERS = ['smtp', 'ses', 'ses-v2', 'postmark', 'resend', 'mailgun', 'sendmail'];

    private static array $jobStarted = [];

    private static ?float $mailStarted = null;

    public function register(): void
    {
        $this->app->singleton(ObservabilityStore::class, function (Application $app): ObservabilityStore {
            return config('observability.store') === 'redis'
                ? new RedisObservabilityStore((string) config('observability.redis_connection', 'observability'))
                : new CacheObservabilityStore(Cache::store(config('observability.cache_store') ?: null));
        });
        $this->app->singleton(MetricsRegistry::class);
        $this->app->singleton(ProviderHostMap::class);
        $this->app->singleton(ProviderCallRecorder::class);
    }

    public function boot(): void
    {
        self::assertSafeConfiguration($this->app);
        if ($this->app->runningInConsole()) {
            $this->commands([HealthCheckCommand::class, HealthRollupCommand::class, HealthPruneCommand::class, AlertsEvaluateCommand::class, HealthFakeCommand::class]);
        }

        $ip = fn (Request $r) => (string) $r->ip();
        $user = fn (Request $r) => (string) ($r->user()?->getAuthIdentifier() ?? $r->ip());
        RateLimiter::for('health-ready', fn (Request $r) => Limit::perMinute(120)->by('health-ready:'.$ip($r)));
        RateLimiter::for('metrics', fn (Request $r) => Limit::perMinute(60)->by('metrics:'.$ip($r)));
        RateLimiter::for('admin-health', fn (Request $r) => Limit::perMinute(60)->by('admin-health:'.$user($r)));
        RateLimiter::for('admin-incident-write', fn (Request $r) => Limit::perMinute(30)->by('admin-incident-write:'.$user($r)));

        // §5.1: the oldest ready job's age comes from this stamp (sub-second precision).
        Queue::createPayloadUsing(fn () => ['pushedAt' => microtime(true)]);

        Event::listen(ResponseReceived::class, fn (ResponseReceived $e) => self::quietly(fn () => $this->app->make(ProviderCallRecorder::class)->onResponse($e)));
        Event::listen(ConnectionFailed::class, fn (ConnectionFailed $e) => self::quietly(fn () => $this->app->make(ProviderCallRecorder::class)->onConnectionFailed($e)));

        Event::listen(MessageSending::class, function (): void {
            self::$mailStarted = microtime(true);
        });
        Event::listen(MessageSent::class, function (): void {
            if (in_array(config('mail.mailers.'.config('mail.default').'.transport'), self::SENDING_MAILERS, true)) {
                ProviderCallRecorder::record('email', 'ok', null, self::$mailStarted !== null ? microtime(true) - self::$mailStarted : null);
            }
            self::$mailStarted = null;
        });

        Event::listen(Authenticated::class, function (Authenticated $e): void {
            $user = $e->user;
            $request = $this->app->bound('request') ? $this->app->make('request') : null;
            $platform = $user instanceof User && $user->platform_role !== null && $request instanceof Request && $request->is('api/v1/admin/*');
            LogContext::user((string) $user->getAuthIdentifier(), $platform);
        });

        Event::listen(JobProcessing::class, function (JobProcessing $e): void {
            self::$jobStarted[$e->job->getJobId() ?? spl_object_id($e->job)] = hrtime(true);
            LogContext::job(['job' => self::jobName($e->job->resolveName()), 'job_id' => (string) ($e->job->uuid() ?? $e->job->getJobId()),
                'queue' => $e->job->getQueue(), 'attempt' => $e->job->attempts()]);
        });
        Event::listen(JobProcessed::class, function (JobProcessed $e): void {
            self::quietly(fn () => Log::info('job.processed', ['job' => self::jobName($e->job->resolveName()), 'queue' => $e->job->getQueue(),
                'attempt' => $e->job->attempts(), 'duration_ms' => self::jobMs($e->job)]));
            LogContext::clearJob();
        });
        Event::listen(JobFailed::class, function (JobFailed $e): void {
            self::quietly(function () use ($e): void {
                Log::warning('job.failed', ['job' => self::jobName($e->job->resolveName()), 'queue' => $e->job->getQueue(),
                    'attempt' => $e->job->attempts(), 'duration_ms' => self::jobMs($e->job),
                    'exception' => $e->exception::class, 'error' => Redactor::redactText(mb_substr($e->exception->getMessage(), 0, 500))]);
                $this->app->make(MetricsRegistry::class)->recordFailedJob((string) $e->job->getQueue());
                if ($e->job->resolveName() === SendQueuedMailable::class && $e->exception instanceof TransportExceptionInterface) {
                    ProviderCallRecorder::record('email', 'error');
                }
            });
            LogContext::clearJob();
        });
    }

    /** §10.4 / S362: refused in production — a held `health:fake` scenario, or a METRICS_TOKEN shorter than 32 characters. */
    public static function assertSafeConfiguration(Application $app): void
    {
        if (! $app->environment('production')) {
            return;
        }
        if (is_file(FakeScenarios::holdPath())) {
            throw new RuntimeException('A health:fake hold flag is present; it is not allowed in production.');
        }
        $token = (string) config('observability.metrics_token', '');
        if ($token !== '' && strlen($token) < 32) {
            throw new RuntimeException('METRICS_TOKEN must be at least 32 characters in production.');
        }
    }

    private static function jobName(string $name): string
    {
        return mb_substr($name, 0, 160);
    }

    private static function jobMs(object $job): ?int
    {
        $key = method_exists($job, 'getJobId') ? ($job->getJobId() ?? spl_object_id($job)) : spl_object_id($job);
        $start = self::$jobStarted[$key] ?? null;
        unset(self::$jobStarted[$key]);

        return is_int($start) ? (int) round((hrtime(true) - $start) / 1e6) : null;
    }

    private static function quietly(callable $callback): void
    {
        try {
            $callback();
        } catch (Throwable) {
            // observability never breaks the work it observes
        }
    }
}
