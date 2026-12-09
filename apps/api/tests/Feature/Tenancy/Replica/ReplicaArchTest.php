<?php

declare(strict_types=1);

namespace Tests\Feature\Tenancy\Replica;

use PHPUnit\Framework\Attributes\Group;
use Symfony\Component\Finder\Finder;
use Tests\TestCase;

/**
 * PHASE-9C §2.2 (Q425, S379): the replica is reached only through ReplicaDb, from the allowlisted read paths. Never from
 * auth, sessions, membership / permission checks, tenant or host resolution, the storefront API, cart, checkout, stock,
 * payments, billing, credits, idempotency, webhooks, aggregators or backup checks. Platform (cross-tenant) replica reads
 * only where PlatformDb is already allowed. Reads source files: runs everywhere.
 */
#[Group('scale')]
#[Group('tenancy')]
#[Group('security')]
class ReplicaArchTest extends TestCase
{
    /** The machinery: the helper, the GUC sync, the request/job boundary, the metrics. */
    private const MACHINERY = [
        'app/Domain/Tenancy/Support/ReplicaDb.php',
        'app/Domain/Tenancy/Replica/PgReplicaProbe.php',
        'app/Domain/Tenancy/Replica/ReplicaHealth.php',
        'app/Domain/Tenancy/Replica/ReplicaProbe.php',
        'app/Domain/Tenancy/Database/RlsSession.php',
        'app/Domain/Tenancy/TenancyServiceProvider.php',
        'app/Domain/Tenancy/Middleware/ResetDatabaseTenant.php',
        'app/Support/Observability/Metrics/MetricsRegistry.php',
        'app/Support/Observability/Metrics/MetricsRenderer.php',
        'app/Domain/Reports/ReportDb.php', // the connection holder ReportController fills from ReplicaDb
    ];

    /** Q425 call sites: file => read kind. */
    private const CALL_SITES = [
        'app/Domain/Audit/Http/Controllers/AuditLogController.php' => 'tenantRead', // merchant audit log list
        'app/Domain/Reports/Http/ReportController.php' => 'tenantRead', // merchant reports (sales, profit, delivery)
        'app/Domain/Admin/Audit/Http/AdminAuditLogController.php' => 'platformRead', // admin audit log list
        'app/Domain/Admin/Analytics/AnalyticsData.php' => 'platformRead', // admin analytics reads
        // PHASE-9D P9D-20 (amends PHASE-9C §2.2): the audit chain verifier streams sealed rows from the admin replica.
        'app/Domain/Security/AuditChain/AuditChainVerifier.php' => 'platformRead',
    ];

    public function test_the_replica_is_reached_only_from_the_allowlisted_call_sites(): void
    {
        $found = [];
        $finder = (new Finder)->files()->name('*.php')->in([base_path('app'), base_path('database'), base_path('routes')]);
        foreach ($finder as $file) {
            $path = str_replace(base_path().'/', '', $file->getRealPath());
            $code = $file->getContents();
            if (preg_match('/ReplicaDb|pgsql_replica|pgsql_admin_replica|replica_connection|ReplicaProbe/', $code) === 1 && ! in_array($path, self::MACHINERY, true)) {
                $found[$path] = true;
            }
        }
        ksort($found);
        $expected = self::CALL_SITES;
        ksort($expected);
        $this->assertSame(array_keys($expected), array_keys($found), 'replica reads outside the Q425 allowlist (PHASE-9C §2.2)');

        foreach (self::CALL_SITES as $path => $kind) {
            $code = (string) file_get_contents(base_path($path));
            $this->assertStringContainsString("->{$kind}(", $code, $path);
            $other = $kind === 'tenantRead' ? 'platformRead' : 'tenantRead';
            $this->assertStringNotContainsString("->{$other}(", $code, $path);
            $this->assertDoesNotMatchRegularExpression('/[\'"]pgsql_(admin_)?replica[\'"]/', $code, "{$path}: only through ReplicaDb");
            if ($kind === 'platformRead') {
                $this->assertMatchesRegularExpression('#^app/Domain/(Admin/|Security/AuditChain/AuditChainVerifier\.php$)#', $path, 'cross-tenant replica reads only where PlatformDb is allowed');
            }
        }
    }

    public function test_never_from_the_forbidden_domains(): void
    {
        $forbidden = ['Identity', 'Stores', 'Cart', 'Orders', 'Inventory', 'Payments', 'Billing', 'Sms', 'Ai', 'Webhooks',
            'Developer', 'Integrations', 'Backups', 'Couriers', 'Pos', 'FraudGuard', 'Domains', 'Staff'];
        foreach ($forbidden as $domain) {
            $dir = base_path("app/Domain/{$domain}");
            if (! is_dir($dir)) {
                continue;
            }
            foreach ((new Finder)->files()->name('*.php')->in($dir) as $file) {
                $this->assertDoesNotMatchRegularExpression('/ReplicaDb|pgsql_(admin_)?replica/', $file->getContents(), $file->getRealPath());
            }
        }
        // Tenancy: only the machinery (no middleware / lookup other than the request-start reset).
        foreach ((new Finder)->files()->name('*.php')->in(base_path('app/Domain/Tenancy')) as $file) {
            $path = str_replace(base_path().'/', '', $file->getRealPath());
            if (preg_match('/ReplicaDb::|->tenantRead\(|->platformRead\(/', $file->getContents()) === 1) {
                $this->assertContains($path, self::MACHINERY, $path);
            }
        }
    }

    public function test_no_connection_has_read_or_write_arrays(): void
    {
        $config = (string) file_get_contents(config_path('database.php'));
        $this->assertDoesNotMatchRegularExpression("/'(read|write)'\s*=>\s*\[/", $config);
        foreach ((array) config('database.connections') as $name => $connection) {
            $this->assertArrayNotHasKey('read', (array) $connection, $name);
            $this->assertArrayNotHasKey('write', (array) $connection, $name);
            $this->assertArrayNotHasKey('sticky', (array) $connection, $name);
        }
    }
}
