<?php

declare(strict_types=1);

namespace App\Domain\Backups\Http;

use App\Domain\Admin\Tenants\AdminPresenter;
use App\Domain\Backups\BackupOverview;
use App\Domain\Backups\BackupPresenter;
use App\Domain\Backups\BackupsDb;
use App\Domain\Backups\Models\BackupRun;
use App\Domain\Backups\Models\RestoreDrill;
use App\Domain\Shared\Http\ApiException;
use Illuminate\Database\Eloquent\Builder;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Validation\Rule;

/**
 * PHASE-9B §7 `/admin/backups…` — read-only (`view_system_health`, throttle `admin-health`); there is no write route
 * (P9B-13, S368). Never reads X-Tenant-Id; every read on the platform connection (BackupsDb).
 */
final class AdminBackupsController
{
    public function overview(BackupOverview $overview): JsonResponse
    {
        return AdminPresenter::json(['data' => $overview->get()]);
    }

    public function runs(Request $request): JsonResponse
    {
        $input = $request->validate([
            'filter' => ['sometimes', 'array:kind,status'],
            'filter.kind' => ['sometimes', 'string', Rule::in(BackupRun::KINDS)],
            'filter.status' => ['sometimes', 'string', Rule::in(BackupRun::STATUSES)],
            'cursor' => ['sometimes', 'nullable', 'string', 'max:512'],
            'per_page' => ['sometimes', 'integer', 'min:1', 'max:100'],
        ]);
        $filter = (array) ($input['filter'] ?? []);
        $query = fn (): Builder => BackupsDb::query(BackupRun::class)
            ->when(isset($filter['kind']), fn (Builder $q) => $q->where('kind', $filter['kind']))
            ->when(isset($filter['status']), fn (Builder $q) => $q->where('status', $filter['status']));
        $page = $query()->orderByDesc('finished_at')->orderByDesc('id')
            ->cursorPaginate((int) ($input['per_page'] ?? 25), ['*'], 'cursor', $input['cursor'] ?? null);

        return AdminPresenter::json([
            'data' => array_map(fn (BackupRun $r) => BackupPresenter::run($r), $page->items()),
            'meta' => [
                'next_cursor' => $page->nextCursor()?->encode(),
                'prev_cursor' => $page->previousCursor()?->encode(),
                'per_page' => $page->perPage(),
                'total' => $query()->count(),
            ],
        ]);
    }

    public function drills(Request $request): JsonResponse
    {
        $input = $request->validate([
            'filter' => ['sometimes', 'array:result'],
            'filter.result' => ['sometimes', 'string', Rule::in(RestoreDrill::RESULTS)],
            'cursor' => ['sometimes', 'nullable', 'string', 'max:512'],
            'per_page' => ['sometimes', 'integer', 'min:1', 'max:100'],
        ]);
        $filter = (array) ($input['filter'] ?? []);
        $query = fn (): Builder => BackupsDb::query(RestoreDrill::class)
            ->when(isset($filter['result']), fn (Builder $q) => $q->where('result', $filter['result']));
        $page = $query()->orderByDesc('started_at')->orderByDesc('id')
            ->cursorPaginate((int) ($input['per_page'] ?? 25), ['*'], 'cursor', $input['cursor'] ?? null);

        return AdminPresenter::json([
            'data' => array_map(fn (RestoreDrill $d) => BackupPresenter::drillSummary($d), $page->items()),
            'meta' => [
                'next_cursor' => $page->nextCursor()?->encode(),
                'prev_cursor' => $page->previousCursor()?->encode(),
                'per_page' => $page->perPage(),
                'total' => $query()->count(),
            ],
        ]);
    }

    public function drill(string $drill): JsonResponse
    {
        $row = preg_match('/^[0-9A-Za-z]{26}$/', $drill) === 1 ? BackupsDb::query(RestoreDrill::class)->find(strtolower($drill)) : null;
        if ($row === null) {
            throw new ApiException(404, 'not_found', 'Resource not found.');
        }

        return AdminPresenter::json(['data' => BackupPresenter::drill($row)]);
    }
}
