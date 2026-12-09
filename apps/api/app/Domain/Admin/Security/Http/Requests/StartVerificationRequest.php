<?php

declare(strict_types=1);

namespace App\Domain\Admin\Security\Http\Requests;

use Illuminate\Foundation\Http\FormRequest;
use Illuminate\Validation\Rule;

/** PHASE-9D §5.1 `POST /admin/audit-logs/verifications` body (AuditChainVerificationInput). */
class StartVerificationRequest extends FormRequest
{
    public function authorize(): bool
    {
        return true; // `platform.can:manage_incidents` on the route
    }

    /** @return array<string, mixed> */
    public function rules(): array
    {
        return [
            'scope' => ['required', 'string', Rule::in(['incremental', 'full', 'tenant'])],
            'tenant_id' => ['nullable', 'required_if:scope,tenant', 'prohibited_unless:scope,tenant', 'string', 'regex:/^[0-9A-Za-z]{26}$/'],
        ];
    }
}
