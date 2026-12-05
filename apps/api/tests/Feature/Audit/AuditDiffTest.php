<?php

declare(strict_types=1);

namespace Tests\Feature\Audit;

use App\Domain\Tenancy\Support\AuditChanges;
use App\Domain\Tenancy\Support\AuditDiff;
use PHPUnit\Framework\Attributes\Group;
use Tests\TestCase;

/** PHASE-9D §4.6 (P9D-21, S403): AuditDiff allowlist / redaction and AuditChanges derivation. */
#[Group('auditchain')]
#[Group('security')]
class AuditDiffTest extends TestCase
{
    protected function setUp(): void
    {
        parent::setUp();
        config(['audit.diff.max_string' => 200, 'audit.diff.subjects.test_subject' => [
            'fields' => ['name', 'status', 'note', 'limits.*', 'tags', 'amount', 'enabled', 'phone', 'webhook_token'],
            'secret' => ['password', 'credentials', 'contact.*'],
        ]]);
    }

    public function test_only_allowlisted_changed_fields_are_kept_secrets_redacted_and_sorted(): void
    {
        $diff = AuditDiff::between(
            ['status' => 'open', 'name' => 'A', 'amount' => 100, 'enabled' => false, 'internal' => 'x', 'password' => 'old-pass', 'credentials' => ['key' => 'k1'], 'same' => 1],
            ['status' => 'fixed', 'name' => 'A', 'amount' => 250, 'enabled' => true, 'internal' => 'y', 'password' => 'new-pass', 'credentials' => ['key' => 'k2'], 'same' => 1],
            'test_subject',
        );

        $this->assertSame([
            'amount' => ['before' => 100, 'after' => 250],
            'credentials' => ['redacted' => true],
            'enabled' => ['before' => false, 'after' => true],
            'password' => ['redacted' => true],
            'status' => ['before' => 'open', 'after' => 'fixed'],
        ], $diff);
        // A listed secret holding an array stays one field (not flattened into unlisted sub-keys); unlisted `internal`
        // and unchanged `name` are omitted.
        $this->assertArrayNotHasKey('internal', $diff);
        $this->assertArrayNotHasKey('name', $diff);
        foreach (['old-pass', 'new-pass', 'k1', 'k2'] as $leak) {
            $this->assertStringNotContainsString($leak, json_encode($diff));
        }
    }

    public function test_a_scalar_secret_field_and_secret_patterns_record_changed_only(): void
    {
        $diff = AuditDiff::between(['credentials' => 'hint-1', 'contact' => ['email' => 'a@b.com', 'phone' => '01712345678']],
            ['credentials' => 'hint-2', 'contact' => ['email' => 'c@d.com', 'phone' => '01812345678']], 'test_subject');

        $this->assertSame([
            'contact.email' => ['redacted' => true],
            'contact.phone' => ['redacted' => true],
            'credentials' => ['redacted' => true],
        ], $diff);
    }

    public function test_secret_looking_or_phone_field_names_never_carry_values_even_when_listed_as_fields(): void
    {
        $diff = AuditDiff::between(['phone' => '01712345678', 'webhook_token' => 'abc'], ['phone' => '01812345678', 'webhook_token' => 'def'], 'test_subject');

        $this->assertSame(['phone' => ['redacted' => true], 'webhook_token' => ['redacted' => true]], $diff);
        // An unlisted secret-looking field is dropped altogether.
        $this->assertSame([], AuditDiff::between(['api_secret' => 'a'], ['api_secret' => 'b'], 'test_subject'));
    }

    public function test_strings_are_capped_and_values_pass_redactor_and_email_masking(): void
    {
        $long = str_repeat('x', 500);
        $token = '12|'.str_repeat('A', 40);
        $diff = AuditDiff::between(
            ['name' => $long, 'note' => 'call 01712345678 or mail rahim@shop.com.bd'],
            ['name' => 'B', 'note' => "Bearer abc.def.ghi and {$token} and +8801812345678 and Shop@Example.com"],
            'test_subject',
        );

        $this->assertSame(200, mb_strlen((string) $diff['name']['before']));
        $json = json_encode($diff);
        foreach (['01712345678', '8801812345678', 'rahim@shop.com.bd', 'Shop@Example.com', 'abc.def.ghi', $token] as $leak) {
            $this->assertStringNotContainsString($leak, $json, $leak);
        }
        $this->assertStringContainsString('[email]', (string) $diff['note']['before']);
        $this->assertStringContainsString('[email]', (string) $diff['note']['after']);
        $this->assertSame('x@y', AuditDiff::maskEmails('x@y'));
        $this->assertSame('to [email].', AuditDiff::maskEmails('to a.b+c@sub.example.org.'));
    }

    public function test_wildcard_patterns_lists_and_non_scalars(): void
    {
        $diff = AuditDiff::between(
            ['limits' => ['orders' => 10, 'staff' => 2], 'tags' => ['a', 'b'], 'status' => new \stdClass],
            ['limits' => ['orders' => 20, 'staff' => 2], 'tags' => ['a', 'c'], 'status' => 'x'],
            'test_subject',
        );

        $this->assertSame([
            'limits.orders' => ['before' => 10, 'after' => 20],
            'status' => ['before' => null, 'after' => 'x'],
            'tags' => ['before' => 'a,b', 'after' => 'a,c'],
        ], $diff);
        // `limits.*` does not match the bare `limits` prefix of another field.
        $this->assertSame([], AuditDiff::between(['limitsx' => 1], ['limitsx' => 2], 'test_subject'));
    }

    public function test_attach_adds_diff_only_when_something_changed_and_keeps_legacy_keys(): void
    {
        $meta = ['from' => 'open', 'to' => 'fixed', 'reason' => 'r'];
        $this->assertSame($meta, AuditDiff::attach($meta, ['status' => 'a'], ['status' => 'a'], 'test_subject'));
        $this->assertSame($meta, AuditDiff::attach($meta, ['status' => 'a'], ['status' => 'b'], 'unknown_subject'));
        $this->assertSame($meta + ['diff' => ['status' => ['before' => 'a', 'after' => 'b']]],
            AuditDiff::attach($meta, ['status' => 'a'], ['status' => 'b'], 'test_subject'));
    }

    public function test_changes_prefer_diff(): void
    {
        $meta = ['from' => 'x', 'to' => 'y', 'changed' => ['n'], 'diff' => [
            'mode' => ['before' => 'sandbox', 'after' => 'live'], 'credentials' => ['redacted' => true], 'bad' => 'scalar', 'arr' => ['before' => ['a'], 'after' => 1],
        ]];

        $this->assertSame([
            ['field' => 'mode', 'kind' => 'values', 'before' => 'sandbox', 'after' => 'live'],
            ['field' => 'credentials', 'kind' => 'redacted', 'before' => null, 'after' => null],
            ['field' => 'arr', 'kind' => 'values', 'before' => null, 'after' => 1],
        ], AuditChanges::present($meta));
    }

    public function test_changes_fall_back_to_legacy_from_to_with_field_or_value(): void
    {
        $this->assertSame([['field' => 'platform_role', 'kind' => 'values', 'before' => 'support', 'after' => 'billing']],
            AuditChanges::present(['field' => 'platform_role', 'from' => 'support', 'to' => 'billing', 'changed' => ['x']]));
        $this->assertSame([['field' => 'value', 'kind' => 'values', 'before' => null, 'after' => 'b']],
            AuditChanges::present(['to' => 'b', 'diff' => []]));
        // Non-scalar from/to skip to the next rule.
        $this->assertSame([['field' => 'a', 'kind' => 'changed', 'before' => null, 'after' => null]],
            AuditChanges::present(['from' => ['x'], 'to' => 'y', 'changed' => ['a']]));
    }

    public function test_changes_fall_back_to_pairs_then_name_lists_then_empty(): void
    {
        $this->assertSame([
            ['field' => 'plan', 'kind' => 'values', 'before' => 'starter', 'after' => 'growth'],
            ['field' => 'role_id', 'kind' => 'values', 'before' => 'r1', 'after' => 'r2'],
        ], AuditChanges::present(['plan' => ['from' => 'starter', 'to' => 'growth'], 'role_id' => ['from' => 'r1', 'to' => 'r2'], 'bad' => ['from' => 1, 'to' => 2, 'x' => 3], 'changes' => ['n']]));

        $this->assertSame([['field' => 'is_default', 'kind' => 'changed', 'before' => null, 'after' => null]], AuditChanges::present(['changed' => ['is_default', 3, '']]));
        $this->assertSame([['field' => 'contact.phone', 'kind' => 'changed', 'before' => null, 'after' => null]], AuditChanges::present(['changes' => ['contact.phone']]));
        $this->assertSame([['field' => 'title', 'kind' => 'changed', 'before' => null, 'after' => null]], AuditChanges::present(['fields' => ['title']]));
        // `changes` as a map (role.updated legacy shape) is not a name list.
        $this->assertSame([], AuditChanges::present(['changes' => ['role' => ['from' => 'A', 'to' => 'B']]]));
        $this->assertSame([], AuditChanges::present(['days' => 7]));
        $this->assertSame([], AuditChanges::present(null));
    }
}
