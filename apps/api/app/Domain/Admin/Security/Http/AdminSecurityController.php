<?php

declare(strict_types=1);

namespace App\Domain\Admin\Security\Http;

use App\Domain\Admin\Security\Http\Requests\UpdateFindingRequest;
use App\Domain\Admin\Security\SecurityOverview;
use App\Domain\Admin\Tenants\AdminPresenter;
use App\Domain\Identity\Models\User;
use App\Domain\Security\Csp\CspCatalog;
use App\Domain\Security\Csp\CspClassifier;
use App\Domain\Security\Findings\FindingPresenter;
use App\Domain\Security\Findings\FindingService;
use App\Domain\Security\Findings\Models\SecurityFinding;
use App\Domain\Security\SecurityDb;
use Carbon\CarbonImmutable;
use Illuminate\Database\Query\Builder;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Validation\Rule;

/**
 * PHASE-9D §5.1 Security page (`/security`, Figma 2167:11866). Overview, advisories and CSP groups: `view_system_health`;
 * pentest finding rows, detail and the drawer save: `manage_incidents` (accepted_risk also `manage_settings`, in
 * FindingService). Everything on the platform connection (SecurityDb); never reads X-Tenant-Id.
 * Lists use an opaque offset cursor (small platform tables, multi-key ordering).
 */
final class AdminSecurityController
{
    private const ADVISORY_SEVERITY_RANK = "case severity when 'critical' then 0 when 'high' then 1 when 'moderate' then 2 else 3 end";

    private const FINDING_SEVERITY_RANK = "case severity when 'critical' then 0 when 'high' then 1 when 'medium' then 2 when 'low' then 3 else 4 end";

    /** Most severe first: a group's class is the highest of its rows. */
    private const CLASS_RANK = ['investigate' => 0, 'review' => 1, 'content' => 2, 'extension' => 3];

    public function __construct(private readonly FindingService $findings) {}

    public function overview(SecurityOverview $overview): JsonResponse
    {
        return AdminPresenter::json(['data' => $overview->get()]);
    }

    public function advisories(Request $request): JsonResponse
    {
        $input = $request->validate([
            'filter' => ['sometimes', 'array:severity,status'],
            'filter.severity' => ['sometimes', 'string', Rule::in(['critical', 'high', 'moderate', 'low'])],
            'filter.status' => ['sometimes', 'string', Rule::in(['open', 'ignored'])],
            'cursor' => ['sometimes', 'nullable', 'string', 'max:512'],
            'per_page' => ['sometimes', 'integer', 'min:1', 'max:100'],
        ]);
        $filter = (array) ($input['filter'] ?? []);
        $query = SecurityDb::connection()->table('dependency_advisories')->whereNull('resolved_at')
            ->whereIn('severity', ['critical', 'high', 'moderate']);
        if (isset($filter['severity'])) {
            $query->where('severity', $filter['severity']);
        }
        if (isset($filter['status'])) {
            $query->where('status', $filter['status']);
        }
        $query->orderByRaw("case status when 'open' then 0 else 1 end")->orderByRaw(self::ADVISORY_SEVERITY_RANK)
            ->orderBy('first_seen_at')->orderBy('id');
        [$rows, $meta] = self::page($query, $input);

        return AdminPresenter::json(['data' => array_map(fn ($a) => [
            'id' => (string) $a->id,
            'ecosystem' => (string) $a->ecosystem,
            'package' => (string) $a->package,
            'apps' => array_values(array_map('strval', (array) json_decode((string) $a->apps, true))),
            'dev_only' => (bool) $a->dev_only,
            'advisory_id' => (string) $a->advisory_id,
            'title' => (string) $a->title,
            'severity' => (string) $a->severity,
            'installed_version' => (string) $a->installed_version,
            'fixed_version' => $a->fixed_version,
            'first_seen_at' => AdminPresenter::ts($a->first_seen_at),
            'status' => (string) $a->status,
            'ignored_until' => FindingPresenter::date($a->ignored_until),
            'ignore_reason' => $a->ignore_reason,
            'linked_pr' => $a->linked_pr,
        ], $rows), 'meta' => $meta]);
    }

    public function cspViolations(Request $request): JsonResponse
    {
        $input = $request->validate([
            'filter' => ['sometimes', 'array:range,app,class'],
            'filter.range' => ['sometimes', 'string', Rule::in(['24h', '7d', '30d'])],
            'filter.app' => ['sometimes', 'string', Rule::in(CspCatalog::APPS)],
            'filter.class' => ['sometimes', 'string', Rule::in(CspCatalog::CLASSES)],
        ]);
        $filter = (array) ($input['filter'] ?? []);
        $hours = ['24h' => 24, '7d' => 168, '30d' => 720][$filter['range'] ?? '24h'];
        $since = CarbonImmutable::now()->subHours($hours)->startOfHour();
        $base = fn () => SecurityDb::connection()->table('csp_violation_counts')->where('hour_start', '>=', $since)
            ->when(isset($filter['app']), fn (Builder $q) => $q->where('app', $filter['app']));

        $groups = [];
        foreach ($base()->selectRaw('directive, app, disposition, blocked, sum(count) as reports, max(updated_at) as seen, max(hour_start) as hour')
            ->groupBy('directive', 'app', 'disposition', 'blocked')->get() as $r) {
            $key = $r->directive.'|'.$r->app.'|'.$r->disposition;
            $class = CspClassifier::classify((string) $r->app, (string) $r->directive, (string) $r->blocked);
            $seen = $r->seen ?? $r->hour;
            $g = $groups[$key] ?? ['directive' => (string) $r->directive, 'app' => (string) $r->app, 'disposition' => (string) $r->disposition,
                'reports' => 0, 'pages' => 0, 'last_seen_at' => null, 'classification' => $class, 'origins' => []];
            $g['reports'] += (int) $r->reports;
            if ($seen !== null && ($g['last_seen_at'] === null || (string) $seen > $g['last_seen_at'])) {
                $g['last_seen_at'] = (string) $seen;
            }
            if (self::CLASS_RANK[$class] < self::CLASS_RANK[$g['classification']]) {
                $g['classification'] = $class;
            }
            $g['origins'][(string) $r->blocked] = ($g['origins'][(string) $r->blocked] ?? 0) + (int) $r->reports;
            $groups[$key] = $g;
        }
        foreach ($base()->selectRaw('directive, app, disposition, count(distinct page) as pages')->groupBy('directive', 'app', 'disposition')->get() as $r) {
            $key = $r->directive.'|'.$r->app.'|'.$r->disposition;
            if (isset($groups[$key])) {
                $groups[$key]['pages'] = (int) $r->pages;
            }
        }
        $out = [];
        foreach ($groups as $g) {
            if (isset($filter['class']) && $g['classification'] !== $filter['class']) {
                continue;
            }
            arsort($g['origins']);
            $top = [];
            foreach (array_slice($g['origins'], 0, 3, true) as $origin => $count) {
                $top[] = ['origin' => (string) $origin, 'count' => (int) $count];
            }
            unset($g['origins']);
            $g['last_seen_at'] = AdminPresenter::ts($g['last_seen_at']);
            $out[] = $g + ['top_blocked_origins' => $top];
        }
        usort($out, fn ($a, $b) => [$b['reports'], $a['directive'], $a['app'], $a['disposition']] <=> [$a['reports'], $b['directive'], $b['app'], $b['disposition']]);

        return AdminPresenter::json(['data' => array_slice($out, 0, 100)]);
    }

    public function findings(Request $request): JsonResponse
    {
        $input = $request->validate([
            'filter' => ['sometimes', 'array:status,severity'],
            'filter.status' => ['sometimes', 'string', Rule::in(SecurityFinding::STATUSES)],
            'filter.severity' => ['sometimes', 'string', Rule::in(SecurityFinding::SEVERITIES)],
            'cursor' => ['sometimes', 'nullable', 'string', 'max:512'],
            'per_page' => ['sometimes', 'integer', 'min:1', 'max:100'],
        ]);
        $filter = (array) ($input['filter'] ?? []);
        $query = SecurityDb::query(SecurityFinding::class)
            ->when(isset($filter['status']), fn ($q) => $q->where('status', $filter['status']))
            ->when(isset($filter['severity']), fn ($q) => $q->where('severity', $filter['severity']))
            ->orderByRaw("case when status in ('open','fixing') then 0 else 1 end")->orderByRaw(self::FINDING_SEVERITY_RANK)
            ->orderByRaw('case when due_on is null then 1 else 0 end')->orderBy('due_on')->orderBy('ref_number');
        $perPage = (int) ($input['per_page'] ?? 25);
        $offset = self::offset($input['cursor'] ?? null);
        $items = $query->offset($offset)->limit($perPage + 1)->get()->all();
        $more = count($items) > $perPage;
        $items = array_slice($items, 0, $perPage);

        return AdminPresenter::json(['data' => FindingPresenter::summaries($items), 'meta' => self::meta($offset, $perPage, $more)]);
    }

    public function finding(string $finding): JsonResponse
    {
        return AdminPresenter::json(['data' => FindingPresenter::detail(FindingService::locate($finding))]);
    }

    public function updateFinding(UpdateFindingRequest $request, string $finding): JsonResponse
    {
        /** @var User $staff */
        $staff = $request->user();
        $updated = $this->findings->update($finding, $request->validated(), $staff);
        SecurityOverview::forget();

        return AdminPresenter::json(['data' => FindingPresenter::detail($updated)]);
    }

    /**
     * @param  array<string, mixed>  $input
     * @return array{0: list<object>, 1: array{next_cursor: string|null, prev_cursor: string|null, per_page: int}}
     */
    private static function page(Builder $query, array $input): array
    {
        $perPage = (int) ($input['per_page'] ?? 25);
        $offset = self::offset($input['cursor'] ?? null);
        $rows = $query->offset($offset)->limit($perPage + 1)->get()->all();
        $more = count($rows) > $perPage;

        return [array_slice($rows, 0, $perPage), self::meta($offset, $perPage, $more)];
    }

    private static function offset(?string $cursor): int
    {
        if ($cursor === null || $cursor === '') {
            return 0;
        }
        $decoded = json_decode((string) base64_decode(strtr($cursor, '-_', '+/'), true), true);

        return is_array($decoded) && is_int($decoded['o'] ?? null) && $decoded['o'] >= 0 && $decoded['o'] <= 1_000_000 ? $decoded['o'] : 0;
    }

    private static function cursor(int $offset): string
    {
        return rtrim(strtr(base64_encode((string) json_encode(['o' => $offset])), '+/', '-_'), '=');
    }

    /** @return array{next_cursor: string|null, prev_cursor: string|null, per_page: int} */
    private static function meta(int $offset, int $perPage, bool $more): array
    {
        return [
            'next_cursor' => $more ? self::cursor($offset + $perPage) : null,
            'prev_cursor' => $offset > 0 ? self::cursor(max(0, $offset - $perPage)) : null,
            'per_page' => $perPage,
        ];
    }
}
