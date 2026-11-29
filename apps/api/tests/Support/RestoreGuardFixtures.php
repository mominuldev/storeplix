<?php

declare(strict_types=1);

namespace Tests\Support;

use App\Domain\Backups\Restore\RestoreConnection;
use App\Domain\Backups\Restore\RestoreRefused;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\File;

/** Phase 9b S374: `guard_restore` / `guard_default` / `guard_compare` connections to real Postgres servers. */
trait RestoreGuardFixtures
{
    private string $default;

    /** @var array<string, mixed> */
    private array $settings;

    protected function setUp(): void
    {
        parent::setUp();
        if (DB::connection()->getDriverName() !== 'pgsql') {
            $this->markTestSkipped('Needs Postgres (two connections to real servers).');
        }
        $this->default = (string) config('database.default');
        // The owner (RLS job: it bypasses RLS) or the superuser (plain job), like the drill's restore user.
        $name = $this->rlsActive() ? (string) config('tenancy.owner_connection') : $this->default;
        $this->settings = (array) config("database.connections.{$name}");
    }

    protected function tearDown(): void
    {
        if (isset($this->settings)) {
            config(['database.default' => $this->default]);
            foreach (['guard_restore', 'guard_default', 'guard_compare'] as $name) {
                DB::purge($name);
            }
            File::deleteDirectory($this->out());
        }
        parent::tearDown();
    }

    private function out(): string
    {
        return sys_get_temp_dir().'/storeplix-restore-guard-'.getmypid();
    }

    /** @param array<string, mixed> $overrides */
    private function restore(array $overrides = []): void
    {
        config(['database.connections.guard_restore' => $overrides + $this->settings]);
        DB::purge('guard_restore');
    }

    /** Another database of the same server: `postgres` is always there and never production. */
    private function copy(): void
    {
        $this->restore(['database' => 'postgres']);
    }

    /** @param array<string, mixed> $overrides */
    private function useDefault(array $overrides): void
    {
        config(['database.connections.guard_default' => $overrides + $this->settings, 'database.default' => 'guard_default']);
    }

    /** @return string|null the refusal, or null when the connection was opened */
    private function refused(?string $compare = null): ?string
    {
        try {
            RestoreConnection::open('guard_restore', [], $compare);

            return null;
        } catch (RestoreRefused $e) {
            return $e->getMessage();
        }
    }

    /** Settings that reach the test server under a name the configuration check cannot compare. */
    private function hiddenAlias(): array
    {
        // libpq connects to `hostaddr` and ignores `host`: the same server, a different name in the configuration.
        return ['host' => "other-name.invalid;hostaddr={$this->address()}"];
    }

    private function address(): string
    {
        return (string) (gethostbyname((string) $this->settings['host']));
    }
}
