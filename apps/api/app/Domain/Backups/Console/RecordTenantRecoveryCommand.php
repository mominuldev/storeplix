<?php

declare(strict_types=1);

namespace App\Domain\Backups\Console;

use App\Domain\Admin\Authorization\PlatformPermission;
use App\Domain\Admin\Authorization\PlatformRole;
use App\Domain\Backups\BackupText;
use App\Domain\Identity\Models\User;
use App\Domain\Observability\Incidents\IncidentService;
use App\Domain\Observability\Incidents\Models\Incident;
use App\Domain\Observability\ObservabilityDb;
use App\Domain\Tenancy\Database\RlsTables;
use App\Domain\Tenancy\Models\Tenant;
use App\Domain\Tenancy\Support\AuditLogger;
use App\Domain\Tenancy\Support\PlatformDb;
use App\Domain\Tenancy\TenantContext;
use Carbon\CarbonImmutable;
use Illuminate\Console\Command;
use Throwable;

/**
 * PHASE-9B §8.4 (P9B-20, S375) `backups:record-tenant-recovery {tenant} --incident=INC-n --operator=<staff email>
 * --tables= --rows= --target= --reason=` — after the reviewed two-person import of one tenant's rows: writes one
 * `audit_logs` row `backup.tenant_rows_restored` (tenant = that tenant, platform actor = the operator; meta: incident,
 * tables, row counts, target time, reason) and a System note on the incident. The operator must be active staff whose
 * role holds `manage_incidents`; the incident must exist.
 */
class RecordTenantRecoveryCommand extends Command
{
    public const ACTION = 'backup.tenant_rows_restored';

    protected $signature = 'backups:record-tenant-recovery {tenant : tenant id (ULID)} {--incident= : INC-n} {--operator= : staff email}
        {--tables= : comma-separated tenant tables} {--rows= : comma-separated row counts per table (same order) or one total}
        {--target= : PITR target time of the copy (ISO-8601)} {--reason= : why the rows were restored}';

    protected $description = "Record (audit + incident note) a restore of one tenant's rows";

    public function handle(AuditLogger $audit, TenantContext $context, IncidentService $incidents): int
    {
        $tenantId = strtolower((string) $this->argument('tenant'));
        // cross-tenant: tenant recovery (the tenants table is a platform table; looked up by id from the operator)
        $tenant = preg_match('/^[0-9a-z]{26}$/', $tenantId) === 1 ? PlatformDb::reroute(Tenant::query())->find($tenantId) : null;
        if ($tenant === null) {
            return $this->refuse('No such tenant.');
        }
        $number = preg_match('/^INC-0*(\d{1,9})$/i', (string) $this->option('incident'), $m) === 1 ? (int) $m[1] : null;
        $incident = $number !== null ? ObservabilityDb::query(Incident::class)->where('number', $number)->first() : null;
        if ($incident === null) {
            return $this->refuse('--incident must name an existing incident (INC-n).');
        }
        $email = strtolower(trim((string) $this->option('operator')));
        $roles = array_values(array_map(fn (PlatformRole $r) => $r->value,
            array_filter(PlatformRole::cases(), fn (PlatformRole $r) => $r->can(PlatformPermission::ManageIncidents))));
        $operator = $email === '' ? null : User::query()->where('email', $email)->whereIn('platform_role', $roles)->whereNull('platform_disabled_at')->first();
        if ($operator === null) {
            return $this->refuse('--operator must be the email of active staff who can manage incidents.');
        }
        $tables = array_values(array_filter(array_map('trim', explode(',', (string) $this->option('tables')))));
        if ($tables === [] || array_diff($tables, RlsTables::TENANT) !== []) {
            return $this->refuse('--tables must list tenant tables (comma-separated).');
        }
        $rowsRaw = array_values(array_filter(array_map('trim', explode(',', (string) $this->option('rows'))), fn ($v) => $v !== ''));
        if ($rowsRaw === [] || array_filter($rowsRaw, fn ($v) => ! ctype_digit($v)) !== [] || (count($rowsRaw) !== 1 && count($rowsRaw) !== count($tables))) {
            return $this->refuse('--rows must be one total or one count per table.');
        }
        $rows = count($rowsRaw) === count($tables) ? array_combine($tables, array_map('intval', $rowsRaw)) : ['total' => (int) $rowsRaw[0]];
        if ((string) $this->option('target') === '') {
            return $this->refuse('--target is required.');
        }
        try {
            $target = CarbonImmutable::parse((string) $this->option('target'))->utc();
        } catch (Throwable) {
            return $this->refuse('--target must be an ISO-8601 time.');
        }
        $reason = BackupText::clean((string) $this->option('reason'), 500);
        if ($reason === null) {
            return $this->refuse('--reason is required.');
        }

        $meta = [
            'incident' => $incident->reference(),
            'tables' => $tables,
            'rows' => $rows,
            'total_rows' => array_sum($rows),
            'target_time' => $target->toIso8601ZuluString(),
            'reason' => $reason,
        ];
        $log = $context->run($tenant->id, fn () => $audit->log(self::ACTION, $tenant, $meta, $operator, platform: true));
        $incidents->systemNote($incident, 'Tenant rows restored for shop '.$tenant->id.' from the copy at '.$target->format('Y-m-d H:i').' UTC: '
            .implode(', ', $tables).' ('.array_sum($rows).' rows). Operator: '.$operator->email.'. Reason: '.$reason);
        $this->info('Recorded '.self::ACTION.' (audit '.$log->id.') and a note on '.$incident->reference().'.');

        return self::SUCCESS;
    }

    private function refuse(string $message): int
    {
        $this->error($message);

        return self::FAILURE;
    }
}
