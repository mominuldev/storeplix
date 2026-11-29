<?php

declare(strict_types=1);

namespace App\Domain\Backups\Http\Requests;

use App\Domain\Backups\Models\BackupRun;
use Illuminate\Foundation\Http\FormRequest;
use Illuminate\Validation\Rule;
use Illuminate\Validation\Validator;

/** PHASE-9B §4.2 `BackupRunReportInput` (unknown keys ignored). The bearer is checked first (BackupReportToken). */
final class BackupRunReportRequest extends FormRequest
{
    public function authorize(): bool
    {
        return true;
    }

    /** @return array<string, list<mixed>> */
    public function rules(): array
    {
        return [
            'run_id' => ['required', 'string', BackupReportRules::RUN_ID],
            'kind' => ['required', 'string', Rule::in(BackupRun::KINDS)],
            'status' => ['required', 'string', Rule::in(BackupRun::STATUSES)],
            'started_at' => ['required', 'string', 'date', BackupReportRules::TIME],
            'finished_at' => ['required', 'string', 'date', BackupReportRules::TIME],
            'label' => ['sometimes', 'nullable', 'string', 'max:64', 'regex:/^[0-9A-Za-z_-]+$/'],
            'size_bytes' => ['sometimes', 'nullable', 'integer:strict'],
            'error' => ['sometimes', 'nullable', 'string', 'max:2000'],
            'reporter' => ['sometimes', 'nullable', 'string', 'max:64', BackupReportRules::REPORTER],
            'tool_version' => ['sometimes', 'nullable', 'string', 'max:32', BackupReportRules::LINE],
        ];
    }

    /** @return list<callable(Validator): void> */
    public function after(): array
    {
        return [function (Validator $validator): void {
            BackupReportRules::recent($validator, 'finished_at', $this->input('finished_at'));
            BackupReportRules::span($validator, $this->input('started_at'), $this->input('finished_at'));
            $size = $this->input('size_bytes');
            if (is_int($size) && $size < 0 && $this->input('kind') !== 'expire' && ! $validator->errors()->has('size_bytes')) {
                $validator->errors()->add('size_bytes', 'Only an expire run may report a negative size.');
            }
        }];
    }
}
