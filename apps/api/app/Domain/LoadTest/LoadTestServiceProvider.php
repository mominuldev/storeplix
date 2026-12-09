<?php

declare(strict_types=1);

namespace App\Domain\LoadTest;

use App\Domain\LoadTest\Console\LoadClean;
use App\Domain\LoadTest\Console\LoadSeed;
use Illuminate\Support\ServiceProvider;

/** PHASE-9C §5.1: the load-test data commands (refused in production, LoadGuard). */
class LoadTestServiceProvider extends ServiceProvider
{
    public function boot(): void
    {
        if ($this->app->runningInConsole()) {
            $this->commands([LoadSeed::class, LoadClean::class]);
        }
    }
}
