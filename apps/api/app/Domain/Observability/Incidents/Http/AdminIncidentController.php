<?php

declare(strict_types=1);

namespace App\Domain\Observability\Incidents\Http;

use App\Domain\Admin\Tenants\AdminPresenter;
use App\Domain\Identity\Models\User;
use App\Domain\Observability\Health\HealthReporter;
use App\Domain\Observability\Incidents\Http\Requests\AddIncidentNoteRequest;
use App\Domain\Observability\Incidents\Http\Requests\OpenIncidentRequest;
use App\Domain\Observability\Incidents\Http\Requests\PostIncidentUpdateRequest;
use App\Domain\Observability\Incidents\Http\Requests\ResolveIncidentRequest;
use App\Domain\Observability\Incidents\Http\Requests\UpdateIncidentRequest;
use App\Domain\Observability\Incidents\IncidentOwners;
use App\Domain\Observability\Incidents\IncidentPresenter;
use App\Domain\Observability\Incidents\IncidentQueries;
use App\Domain\Observability\Incidents\IncidentService;
use App\Domain\Observability\Incidents\Models\Incident;
use Carbon\CarbonImmutable;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Validation\Rule;

/**
 * PHASE-9A §7 `/admin/incidents…`. Reads: `view_system_health`; writes: `manage_incidents` (+ `throttle:admin-write`,
 * `throttle:admin-incident-write`). Never reads X-Tenant-Id; everything on the platform connection.
 */
final class AdminIncidentController
{
    public function __construct(
        private readonly IncidentService $incidents,
        private readonly IncidentQueries $queries,
        private readonly HealthReporter $health,
    ) {}

    public function index(Request $request): JsonResponse
    {
        $input = $request->validate([
            'filter' => ['sometimes', 'array:status,severity'],
            'filter.status' => ['sometimes', 'string', Rule::in(['ongoing', 'resolved'])],
            'filter.severity' => ['sometimes', 'string', Rule::in(Incident::SEVERITIES)],
            'cursor' => ['sometimes', 'nullable', 'string', 'max:512'],
            'per_page' => ['sometimes', 'integer', 'min:1', 'max:100'],
        ]);
        $filter = (array) ($input['filter'] ?? []);
        $page = $this->queries->page($filter, (int) ($input['per_page'] ?? 25), $input['cursor'] ?? null);

        return AdminPresenter::json([
            'data' => $this->presenter()->summaries($page->items()),
            'meta' => [
                'next_cursor' => $page->nextCursor()?->encode(),
                'prev_cursor' => $page->previousCursor()?->encode(),
                'per_page' => $page->perPage(),
            ] + $this->queries->meta($filter),
        ]);
    }

    public function show(Request $request, string $incident): JsonResponse
    {
        return $this->detail(IncidentService::locate($incident), $request);
    }

    public function owners(Request $request): JsonResponse
    {
        return AdminPresenter::json(['data' => IncidentOwners::options(self::staff($request))]);
    }

    public function metrics(string $incident): JsonResponse
    {
        return AdminPresenter::json(['data' => $this->queries->metrics(IncidentService::locate($incident))]);
    }

    public function store(OpenIncidentRequest $request): JsonResponse
    {
        /** @var array{title: string, severity: string, components: list<string>, status: string, body: string} $input */
        $input = $request->validated();

        return $this->detail($this->incidents->open($input, self::staff($request)), $request, 201);
    }

    public function update(UpdateIncidentRequest $request, string $incident): JsonResponse
    {
        /** @var array{revision: int, title?: string, severity?: string, components?: list<string>, owner_id?: string|null} $input */
        $input = $request->validated();

        return $this->detail($this->incidents->updateDetails(IncidentService::locate($incident), $input, self::staff($request)), $request);
    }

    public function postUpdate(PostIncidentUpdateRequest $request, string $incident): JsonResponse
    {
        $input = $request->validated();

        return $this->detail($this->incidents->postUpdate(IncidentService::locate($incident), (int) $input['revision'],
            $input['status'] ?? null, (string) $input['body'], self::staff($request)), $request);
    }

    public function note(AddIncidentNoteRequest $request, string $incident): JsonResponse
    {
        return $this->detail($this->incidents->addNote(IncidentService::locate($incident), (string) $request->validated('body'), self::staff($request)), $request);
    }

    public function resolve(ResolveIncidentRequest $request, string $incident): JsonResponse
    {
        $input = $request->validated();

        return $this->detail($this->incidents->resolve(IncidentService::locate($incident), (int) $input['revision'],
            CarbonImmutable::parse((string) $input['impact_ended_at'])->utc(), (string) $input['cause'], (string) $input['summary'],
            self::staff($request)), $request);
    }

    private function detail(Incident $incident, Request $request, int $status = 200): JsonResponse
    {
        return AdminPresenter::json(['data' => $this->presenter()->detail($incident->refresh(), self::staff($request))], $status);
    }

    private function presenter(): IncidentPresenter
    {
        return new IncidentPresenter($this->health->statuses());
    }

    private static function staff(Request $request): User
    {
        /** @var User $user */
        $user = $request->user();

        return $user;
    }
}
