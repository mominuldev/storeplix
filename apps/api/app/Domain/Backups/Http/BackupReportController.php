<?php

declare(strict_types=1);

namespace App\Domain\Backups\Http;

use App\Domain\Backups\BackupPresenter;
use App\Domain\Backups\BackupReports;
use App\Domain\Backups\Http\Requests\BackupRunReportRequest;
use App\Domain\Backups\Http\Requests\BackupStatusReportRequest;
use App\Domain\Backups\Http\Requests\RestoreDrillReportRequest;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Response;

/**
 * PHASE-9B §4 machine endpoints (internal listener only; bearer BACKUP_REPORT_TOKEN via BackupReportToken; throttle
 * `backup-report`): `POST /internal/backups/runs` and `/drills` → 201 created / 200 replay with the stored row;
 * `/status` → 202 (stored or ignored as not newer).
 */
final class BackupReportController
{
    public function __construct(private readonly BackupReports $reports) {}

    public function runs(BackupRunReportRequest $request): JsonResponse
    {
        [$row, $created] = $this->reports->run($request->validated());

        return self::json(['data' => BackupPresenter::run($row)], $created ? 201 : 200);
    }

    public function drills(RestoreDrillReportRequest $request): JsonResponse
    {
        [$row, $created] = $this->reports->drill($request->validated());

        return self::json(['data' => BackupPresenter::drill($row)], $created ? 201 : 200);
    }

    public function status(BackupStatusReportRequest $request): Response
    {
        $this->reports->status($request->validated());

        return new Response('', 202, ['Cache-Control' => 'no-store']);
    }

    /** @param array<string, mixed> $body */
    private static function json(array $body, int $status): JsonResponse
    {
        return new JsonResponse($body, $status, ['Cache-Control' => 'no-store']);
    }
}
