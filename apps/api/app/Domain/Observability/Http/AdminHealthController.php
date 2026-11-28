<?php

declare(strict_types=1);

namespace App\Domain\Observability\Http;

use App\Domain\Admin\Tenants\AdminPresenter;
use App\Domain\Observability\Health\HealthReporter;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Validation\Rule;

/** PHASE-9A §5.3 / §5.5 `GET /admin/health` and `/admin/health/summary` (platform permission `view_system_health`). */
final class AdminHealthController
{
    public function __construct(private readonly HealthReporter $reporter) {}

    public function overview(Request $request): JsonResponse
    {
        $input = $request->validate(['range' => ['sometimes', 'string', Rule::in(array_keys(HealthReporter::RANGES))]]);

        return AdminPresenter::json(['data' => $this->reporter->overview((string) ($input['range'] ?? '24h'))]);
    }

    public function summary(): JsonResponse
    {
        return AdminPresenter::json(['data' => $this->reporter->summary()]);
    }
}
