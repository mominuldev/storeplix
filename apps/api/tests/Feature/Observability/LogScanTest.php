<?php

declare(strict_types=1);

namespace Tests\Feature\Observability;

use App\Domain\Admin\Authorization\PlatformRole;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\Mail;
use PHPUnit\Framework\Attributes\Group;
use Tests\Support\ObservabilityFixtures;
use Tests\Support\PlatformStaffFixtures;
use Tests\TestCase;

/**
 * PHASE-9A S350 log scan: runs credential-heavy flows (register, login, failed login, password change, OTP send, admin
 * session, incident with a phone in its body, error paths) with every record going through the JSON channel, then scans
 * the whole captured log for the known secrets and unmasked phone numbers.
 */
#[Group('observability')]
#[Group('security')]
class LogScanTest extends TestCase
{
    use ObservabilityFixtures, PlatformStaffFixtures, RefreshDatabase;

    public function test_no_known_secret_reaches_a_log_line(): void
    {
        Mail::fake();
        $file = $this->captureJsonLog();
        $password = 'Sup3r-secret-pass!';
        $newPassword = 'An0ther-secret-pass!';

        $this->postJson('/api/v1/auth/register', ['name' => 'Scan Owner', 'email' => 'scan@example.com', 'password' => $password,
            'password_confirmation' => $password, 'phone' => '01711-222333'])->assertCreated();
        $this->postJson('/api/v1/auth/login', ['email' => 'scan@example.com', 'password' => 'wrong-'.$password])->assertStatus(422);
        $this->postJson('/api/v1/auth/login', ['email' => 'scan@example.com', 'password' => $password])->assertOk();
        $this->putJson('/api/v1/auth/password', ['current_password' => $password, 'password' => $newPassword, 'password_confirmation' => $newPassword]);
        $this->postJson('/api/v1/auth/otp/send', ['phone' => '01811-444555', 'purpose' => 'login']);
        $this->withHeaders(['Authorization' => 'Bearer 7|'.str_repeat('Zx9', 15), 'X-Storefront-Key' => 'sf-secret-key-123'])
            ->getJson('/api/v1/storefront/config')->assertStatus(401);
        $this->getJson('/api/v1/health/ready?token=query-secret-999')->assertOk();

        $staff = $this->staffUser(PlatformRole::Support);
        $this->flushSession();
        $this->flushHeaders();
        $this->app['auth']->forgetGuards();
        $this->asAdminSurface()->withHeaders($this->adminHeaders($staff))->postJson('/api/v1/admin/incidents', [
            'title' => 'Scan incident', 'severity' => 'sev3', 'components' => ['sms'], 'status' => 'investigating',
            'body' => 'Customer 01912345678 reported OTP 482913 not arriving.',
        ])->assertCreated();
        Log::warning('provider.failed', ['url' => 'https://api.test/cb?signature=sig-secret-1&ok=1', 'card' => '4111111111111111', 'api_key' => 'k-secret']);

        $raw = (string) file_get_contents($file);
        $this->assertNotSame('', $raw);
        foreach ([$password, $newPassword, '01711222333', '01711-222333', '01811444555', '01912345678', str_repeat('Zx9', 15),
            'sf-secret-key-123', 'query-secret-999', 'sig-secret-1', '4111111111111111', 'k-secret', '482913', 'Scan incident body'] as $secret) {
            $this->assertStringNotContainsString($secret, $raw, "secret in the log: {$secret}");
        }
        foreach ($this->logLines($file) as $line) {
            $this->assertArrayHasKey('time', $line);
            $this->assertArrayHasKey('level', $line);
        }
        $this->assertNotEmpty($this->linesWithMessage($file, 'http.request'));
    }
}
