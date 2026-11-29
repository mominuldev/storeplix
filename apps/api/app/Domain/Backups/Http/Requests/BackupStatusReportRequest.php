<?php

declare(strict_types=1);

namespace App\Domain\Backups\Http\Requests;

use Illuminate\Foundation\Http\FormRequest;
use Illuminate\Validation\Validator;

/** PHASE-9B §4.4 `BackupStatusReportInput` (unknown keys ignored). */
final class BackupStatusReportRequest extends FormRequest
{
    public function authorize(): bool
    {
        return true;
    }

    /** @return array<string, list<mixed>> */
    public function rules(): array
    {
        $time = ['sometimes', 'nullable', 'string', 'date', BackupReportRules::TIME];

        return [
            'reported_at' => ['required', 'string', 'date', BackupReportRules::TIME],
            'reporter' => ['sometimes', 'nullable', 'string', 'max:64', BackupReportRules::REPORTER],
            'earliest_recovery_at' => $time,
            'latest_recovery_at' => $time,
            'repository' => ['required', 'array'],
            'repository.size_bytes' => ['required', 'integer:strict', 'min:0'],
            'repository.full_count' => ['required', 'integer:strict', 'min:0', 'max:2147483647'],
            'repository.differential_count' => ['required', 'integer:strict', 'min:0', 'max:2147483647'],
            'repository.wal_size_bytes' => ['required', 'integer:strict', 'min:0'],
            'repository.encrypted' => ['required', 'boolean'],
            'archiver' => ['sometimes', 'nullable', 'array'],
            'archiver.last_archived_at' => $time,
            'archiver.last_archived_wal' => ['sometimes', 'nullable', 'string', BackupReportRules::WAL_SEGMENT],
            'archiver.failed_count' => ['sometimes', 'nullable', 'integer:strict', 'min:0'],
            'archiver.last_failed_at' => $time,
            'archiver.last_failed_wal' => ['sometimes', 'nullable', 'string', BackupReportRules::WAL_SEGMENT],
            'archiver.archive_mode' => ['sometimes', 'nullable', 'string', 'in:on,off,always'],
        ];
    }

    /** @return list<callable(Validator): void> */
    public function after(): array
    {
        return [function (Validator $validator): void {
            BackupReportRules::recent($validator, 'reported_at', $this->input('reported_at'));
            BackupReportRules::order($validator, 'earliest_recovery_at', $this->input('earliest_recovery_at'), $this->input('latest_recovery_at'), 'The earliest recovery point must not be after the latest.');
        }];
    }
}
