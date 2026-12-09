<?php

declare(strict_types=1);

namespace App\Domain\Security\Dependencies;

use RuntimeException;

/**
 * PHASE-9D §3 / P9D-24: a dependency-audit pull refused for a fixed reason (logged as `security.dependency_audit_rejected`
 * with `reason`; the message never carries file contents or the token).
 */
final class DependencyAuditRejected extends RuntimeException
{
    public const REASONS = ['http_error', 'no_run', 'no_artifact', 'redirect_refused', 'too_large', 'bad_zip', 'invalid_json', 'invalid_schema', 'run_mismatch'];

    public function __construct(public readonly string $reason, string $message = '')
    {
        parent::__construct($message !== '' ? $message : $reason);
    }
}
