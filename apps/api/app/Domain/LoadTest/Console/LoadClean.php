<?php

declare(strict_types=1);

namespace App\Domain\LoadTest\Console;

use App\Domain\Tenancy\Support\PlatformDb;
use Illuminate\Console\Command;

/**
 * PHASE-9C §5.1: `load:clean` deletes the tenants load:seed created — only those whose name carries the seeder's HMAC
 * marker for their own id (never by name pattern alone) — with everything that cascades from them, and their owner
 * users when they belong to no other tenant. Same refusals as load:seed.
 */
class LoadClean extends Command
{
    protected $signature = 'load:clean';

    protected $description = 'Delete the load-test shops created by load:seed (never in production)';

    public function handle(): int
    {
        if (($why = LoadGuard::refusal()) !== null) {
            $this->error($why);

            return self::FAILURE;
        }
        $tenants = LoadShops::ownTenants();
        // cross-tenant: load clean, only this seeder's own tenants (HMAC marker checked in LoadShops::ownTenants)
        $db = PlatformDb::connection();
        $users = 0;
        foreach ($tenants as $tenant) {
            $db->transaction(function () use ($db, $tenant, &$users) {
                $owners = $db->table('tenant_users')->where('tenant_id', $tenant->id)->pluck('user_id')->all();
                $db->table('tenants')->where('id', $tenant->id)->delete();
                foreach ($owners as $userId) {
                    $users += $db->table('users')->where('id', $userId)->where('email', 'like', 'load-%@load.storeplix.test')
                        ->whereNotExists(fn ($q) => $q->from('tenant_users')->whereColumn('tenant_users.user_id', 'users.id'))->delete();
                }
            });
            $this->line('deleted '.$tenant->name);
        }
        $this->info(sprintf('Deleted %d load-test tenant(s) and %d user(s).', count($tenants), $users));

        return self::SUCCESS;
    }
}
