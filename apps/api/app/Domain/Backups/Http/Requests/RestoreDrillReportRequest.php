<?php

declare(strict_types=1);

namespace App\Domain\Backups\Http\Requests;

use App\Domain\Backups\Models\RestoreDrill;
use Illuminate\Foundation\Http\FormRequest;
use Illuminate\Validation\Rule;
use Illuminate\Validation\Validator;

/** PHASE-9B §4.3 `RestoreDrillReportInput` (unknown keys ignored; one entry per check key). */
final class RestoreDrillReportRequest extends FormRequest
{
    public function authorize(): bool
    {
        return true;
    }

    /** @return array<string, list<mixed>> */
    public function rules(): array
    {
        $seconds = ['sometimes', 'nullable', 'integer:strict', 'min:0', 'max:86400'];

        return [
            'run_id' => ['required', 'string', BackupReportRules::RUN_ID],
            'started_at' => ['required', 'string', 'date', BackupReportRules::TIME],
            'finished_at' => ['required', 'string', 'date', BackupReportRules::TIME],
            'target_time' => ['required', 'string', 'date', BackupReportRules::TIME],
            'result' => ['required', 'string', Rule::in(RestoreDrill::RESULTS)],
            'run_by' => ['sometimes', 'nullable', 'string', 'max:80'],
            'host' => ['sometimes', 'nullable', 'string', 'max:64', BackupReportRules::REPORTER],
            'restored_from_label' => ['sometimes', 'nullable', 'string', 'max:64', BackupReportRules::LINE],
            'recovered_to' => ['sometimes', 'nullable', 'string', 'date', BackupReportRules::TIME],
            'durations' => ['required', 'array'],
            'durations.restore_seconds' => $seconds,
            'durations.wal_replay_seconds' => $seconds,
            'durations.verify_seconds' => $seconds,
            'durations.total_seconds' => ['required', 'integer:strict', 'min:0', 'max:86400'],
            'checks' => ['present', 'array', 'max:12'],
            'checks.*' => ['array'],
            'checks.*.key' => ['required', 'string', Rule::in(array_keys(RestoreDrill::CHECKS)), 'distinct'],
            'checks.*.passed' => ['required', 'boolean'],
            'checks.*.detail' => ['sometimes', 'nullable', 'string', 'max:200'],
            'notes' => ['sometimes', 'nullable', 'string', 'max:2000'],
            'release' => ['sometimes', 'nullable', 'string', 'max:64', BackupReportRules::LINE],
        ];
    }

    /** @return list<callable(Validator): void> */
    public function after(): array
    {
        return [function (Validator $validator): void {
            BackupReportRules::recent($validator, 'finished_at', $this->input('finished_at'));
            BackupReportRules::span($validator, $this->input('started_at'), $this->input('finished_at'));
            BackupReportRules::order($validator, 'target_time', $this->input('target_time'), $this->input('started_at'), 'The target time must not be after the drill start.');
            $d = $this->input('durations');
            if (is_array($d) && is_int($d['total_seconds'] ?? null) && ! $validator->errors()->has('durations.total_seconds')) {
                $parts = 0;
                foreach (['restore_seconds', 'wal_replay_seconds', 'verify_seconds'] as $k) {
                    $parts += is_int($d[$k] ?? null) ? $d[$k] : 0;
                }
                if ($d['total_seconds'] < $parts) {
                    $validator->errors()->add('durations.total_seconds', 'The total must be at least the sum of the stages.');
                }
            }
        }];
    }
}
