<?php

declare(strict_types=1);

namespace App\Domain\Backups;

use App\Domain\Observability\Alerts\AlertRules;
use App\Domain\Observability\Health\HealthReporter;
use App\Domain\Observability\Incidents\IncidentPresenter;
use App\Domain\Observability\Incidents\Models\Incident;
use App\Domain\Observability\ObservabilityDb;
use Illuminate\Support\Facades\Cache;

/**
 * PHASE-9B §7.1 `BackupOverview` (Figma 2158:11503), cached 15 s: the summary (same BackupHealth code as the card), the
 * policy from config, the three backup rules from `obs:alerts`, up to five open incidents naming `backups`, and the
 * runbook link.
 */
final class BackupOverview
{
    public const CACHE_KEY = 'obs:backups:overview';

    public function __construct(private readonly BackupHealth $health, private readonly HealthReporter $reporter) {}

    /** @return array<string, mixed> */
    public function get(): array
    {
        return Cache::remember(self::CACHE_KEY, 15, fn () => $this->build());
    }

    public static function forget(): void
    {
        Cache::forget(self::CACHE_KEY);
    }

    /** @return array<string, mixed> */
    public function build(): array
    {
        $open = ObservabilityDb::query(Incident::class)->where('status', '<>', Incident::RESOLVED)
            ->orderByDesc('started_at')->orderByDesc('id')->get()
            ->filter(fn (Incident $i) => in_array('backups', (array) $i->components, true))->take(5)->values();

        return [
            'summary' => BackupPresenter::summary($this->health->facts()),
            'policy' => BackupPresenter::policy(),
            'alert_rules' => array_values(array_filter($this->reporter->alertRules(), fn (array $r) => in_array($r['key'], AlertRules::BACKUP_KEYS, true))),
            'open_incidents' => (new IncidentPresenter($this->reporter->statuses()))->summaries($open),
            'runbook_url' => (string) config('backups.runbook_url', 'docs/deployment/BACKUP-RESTORE.md'),
        ];
    }
}
