<?php

declare(strict_types=1);

namespace App\Domain\LoadTest\Console;

use Illuminate\Console\Command;

/**
 * PHASE-9C §5.1: `load:seed {--shops=20} {--products=50}` — the load-test shops load-01 … load-NN (hosts
 * load-NN.localhost), see LoadShops. Refused in production and unless LOAD_TOOLS_ENABLED=true with fake / log
 * outbound drivers (LoadGuard). Idempotent.
 */
class LoadSeed extends Command
{
    protected $signature = 'load:seed {--shops=20 : Number of shops (load-01 …)} {--products=50 : Products per shop}';

    protected $description = 'Seed the load-test shops (never in production)';

    public function handle(LoadShops $shops): int
    {
        if (($why = LoadGuard::refusal()) !== null) {
            $this->error($why);

            return self::FAILURE;
        }
        $count = filter_var($this->option('shops'), FILTER_VALIDATE_INT);
        $products = filter_var($this->option('products'), FILTER_VALIDATE_INT);
        if ($count === false || $count < 1 || $count > (int) config('loadtest.max_shops', 50)) {
            $this->error('--shops must be 1–'.config('loadtest.max_shops', 50).'.');

            return self::INVALID;
        }
        if ($products === false || $products < 1 || $products > (int) config('loadtest.max_products', 500)) {
            $this->error('--products must be 1–'.config('loadtest.max_products', 500).'.');

            return self::INVALID;
        }

        for ($i = 1; $i <= $count; $i++) {
            $r = $shops->seed($i, $products);
            $this->line(sprintf('%s %s  host %s  products %d', $r['created'] ? 'created' : 'ok     ', LoadShops::slug($i), LoadShops::host($i), $r['products']));
        }
        $this->info("Seeded {$count} load-test shop(s).");

        return self::SUCCESS;
    }
}
