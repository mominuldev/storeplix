import {
  BACKUP_RUN_KINDS,
  formatBackupBytes,
  type BackupOverview,
  type BackupPolicy,
  type BackupRef,
  type BackupRunStatus,
  type BackupSummary,
} from '@storeplix/types';
import { Button, Card, Skeleton, buttonVariants, cn } from '@storeplix/ui';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, BarChart3, Check, Clock, Layers, Package, Search, Shield } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Empty } from '../../components/States';
import { api } from '../../lib/api';
import { HealthBreadcrumb, HealthStatusBadge, StatCard } from '../components';
import { ago, duration } from '../format';
import { BackupRunsSection, RestoreDrillsSection } from './BackupTables';
import {
  BACKUP_POLL_MS,
  DEFAULT_RUNBOOK,
  DRILL_RESULT_LABELS,
  backupKeys,
  dayTime,
  drillDuration,
  secondsSince,
  walTone,
  weekdayTime,
  windowDays,
} from './format';
import { RestoreDrillDrawer } from './RestoreDrillDrawer';
import { RunbookButton } from './RunbookButton';

const RUN_STATUSES: BackupRunStatus[] = ['succeeded', 'failed'];

/** Stale banner 2157:12441: no report from the backup host for 2 × the report interval. */
function StaleBackupBanner({ summary, policy }: { summary: BackupSummary; policy: BackupPolicy }) {
  const since = secondsSince(summary.reported_at);
  return (
    <p role="alert" className="flex items-center gap-2.5 rounded-lg bg-warning-bg px-4 py-3 text-body text-text-primary">
      <AlertTriangle aria-hidden className="size-4 shrink-0 text-warning" />
      Backup status is stale — the last report arrived {since === null ? 'a while' : duration(since)} ago (expected every {policy.report_interval_minutes} min).
      Check the backup host and BACKUP_REPORT_TOKEN.
    </p>
  );
}

/** Reasons strip under the header when not operational (same note as the card, all reasons worst first). */
function ReasonsBanner({ overview }: { overview: BackupOverview }) {
  const { summary } = overview;
  if (summary.status !== 'degraded' && summary.status !== 'down') return null;
  const incident = overview.open_incidents[0];
  return (
    <section
      aria-label="Backup status reasons"
      className={cn(
        'flex flex-col gap-3 rounded-card border px-5 py-4 sm:flex-row sm:items-center',
        summary.status === 'down' ? 'border-danger bg-danger-bg' : 'border-warning bg-warning-bg',
      )}
    >
      <AlertTriangle aria-hidden className={cn('size-5 shrink-0', summary.status === 'down' ? 'text-danger' : 'text-warning')} />
      <ul className="flex min-w-0 flex-1 flex-col gap-0.5 text-body font-medium text-text-primary">
        {summary.status_reasons.map((r) => (
          <li key={r}>{r}</li>
        ))}
      </ul>
      {incident && (
        <Link to={`/integration-health/incidents/${incident.id}`} className={cn(buttonVariants({ variant: 'secondary', size: 'sm' }), 'shrink-0')}>
          View {incident.reference}
        </Link>
      )}
    </section>
  );
}

function backupHint(ref: BackupRef | null): string {
  if (!ref) return 'None reported yet';
  return [weekdayTime(ref.started_at), duration(ref.duration_seconds), formatBackupBytes(ref.size_bytes)].join(' · ');
}

const toneClass = {
  default: '',
  warning: 'text-warning',
  danger: 'text-danger',
} as const;

// Stat tiles 2158:11525 + 2158:11840 (3 + 3; 2-up then 1-up below lg).
function Tiles({ overview }: { overview: BackupOverview }) {
  const { summary: s, policy } = overview;
  const rw = s.recovery_window;
  const fullAge = s.last_full ? secondsSince(s.last_full.finished_at) : null;
  const diffAge = s.last_differential ? secondsSince(s.last_differential.finished_at) : null;
  const maxAge = policy.thresholds.base_backup_max_age_hours * 3600;
  const newestAge = [fullAge, diffAge].filter((a): a is number => a !== null).reduce<number | null>((m, a) => (m === null || a < m ? a : m), null);
  const ageTone = newestAge !== null && newestAge > maxAge ? 'warning' : 'default';
  const wal = s.wal;
  const walAge = secondsSince(wal.last_archived_at);
  const drill = s.last_drill;
  const drillOver = drill ? drill.duration_seconds >= policy.targets.rto_seconds : false;
  const repo = s.repository;

  const value = (text: string, tone: keyof typeof toneClass = 'default') => <span className={toneClass[tone]}>{text}</span>;

  return (
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
      <StatCard
        icon={<Clock />}
        label="Recoverable window"
        value={windowDays(rw.days)}
        hint={rw.earliest_at && rw.latest_at ? `${dayTime(rw.earliest_at)} → ${dayTime(rw.latest_at)} (Asia/Dhaka)` : 'Not known yet'}
      />
      <StatCard icon={<Package />} label="Last full backup" value={value(ago(fullAge), ageTone)} hint={backupHint(s.last_full)} />
      <StatCard icon={<Layers />} label="Last differential" value={value(ago(diffAge), ageTone)} hint={backupHint(s.last_differential)} />
      <StatCard
        icon={<BarChart3 />}
        tone={walTone[wal.state] === 'danger' ? 'danger' : walTone[wal.state] === 'warning' ? 'warning' : 'brand'}
        label="WAL archive"
        value={value(wal.state === 'off' ? 'Off' : ago(walAge), walTone[wal.state])}
        hint={
          wal.state === 'failing' && wal.last_failure_message
            ? wal.last_failure_message
            : `Lag ${duration(wal.lag_seconds)} · ${wal.failures_24h ?? '—'} failure${wal.failures_24h === 1 ? '' : 's'} · 24 h`
        }
        hintTone={wal.state === 'failing' || wal.state === 'off' ? 'danger' : wal.state === 'stale' ? 'warning' : 'muted'}
      />
      <StatCard
        icon={<Shield />}
        label="Repository size"
        value={formatBackupBytes(repo.size_bytes)}
        hint={[
          `${repo.full_count ?? '—'} full`,
          `${repo.differential_count ?? '—'} differential`,
          `WAL ${formatBackupBytes(repo.wal_size_bytes)}`,
          repo.encrypted ? 'encrypted' : 'not encrypted',
        ].join(' · ')}
        hintTone={repo.encrypted ? 'muted' : 'danger'}
      />
      <StatCard
        icon={<Check />}
        tone={drill?.result === 'failed' ? 'danger' : s.drill_overdue_days ? 'warning' : 'brand'}
        label="Last restore drill"
        value={drill ? value(drillDuration(drill.duration_seconds), drillOver ? 'warning' : 'default') : '—'}
        hint={
          drill
            ? [
                dayTime(drill.started_at),
                `${drillDuration(policy.targets.rto_seconds)} target`,
                `${DRILL_RESULT_LABELS[drill.result]} ${drill.checks_passed}/${drill.checks_total}`,
                s.drill_overdue_days ? `overdue (${s.drill_overdue_days} days)` : null,
              ]
                .filter(Boolean)
                .join(' · ')
            : 'No restore drill yet'
        }
        hintTone={drill?.result === 'failed' ? 'danger' : s.drill_overdue_days || !drill ? 'warning' : 'muted'}
      />
    </div>
  );
}

function PolicyRow({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex gap-3 text-body">
      <dt className="w-[110px] shrink-0 text-text-secondary">{label}</dt>
      <dd className="min-w-0 flex-1 font-medium break-words text-text-primary">{value}</dd>
    </div>
  );
}

function PolicyColumn({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <h3 className="text-caption font-medium text-text-muted uppercase">{title}</h3>
      <dl className="flex flex-col gap-2">{children}</dl>
    </div>
  );
}

// Backup policy 2158:11887 (read-only, from config): Schedule · Retention & storage · Targets. Columns stack below lg.
function PolicyPanel({ policy }: { policy: BackupPolicy }) {
  const repo = [policy.repository.type, policy.repository.bucket, policy.repository.region].filter(Boolean).join(' · ');
  return (
    <Card className="flex flex-col gap-4 p-5" aria-label="Backup policy">
      <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
        <h2 className="text-body-lg font-medium text-text-primary">Backup policy</h2>
        <span className="text-caption text-text-muted">Read-only · from the backup config · change it in the infrastructure repo, not here</span>
      </div>
      <div className="grid gap-6 md:grid-cols-2 xl:grid-cols-3 xl:gap-8">
        <PolicyColumn title="Schedule">
          <PolicyRow label="Full backup" value={`Weekly · ${policy.schedule.full}`} />
          <PolicyRow label="Differential" value={policy.schedule.differential} />
          <PolicyRow label="WAL archiving" value={`Continuous · archive_timeout ${policy.schedule.wal_archive_timeout_seconds} s`} />
          <PolicyRow label="Time zone" value={policy.timezone} />
        </PolicyColumn>
        <PolicyColumn title="Retention & storage">
          <PolicyRow label="Retention" value={`${policy.retention_days} days`} />
          <PolicyRow label="Encryption" value={policy.encryption ? 'On · repository key' : 'Off'} />
          <PolicyRow label="Repository" value={repo || '—'} />
          <PolicyRow label="Credentials" value="Never shown here" />
        </PolicyColumn>
        <PolicyColumn title="Targets">
          <PolicyRow label="RPO" value={`≤ ${duration(policy.targets.rpo_seconds)}`} />
          <PolicyRow label="RTO" value={`< ${drillDuration(policy.targets.rto_seconds)}`} />
          <PolicyRow
            label="Restore drill"
            value={`${policy.drill_interval_days === 30 ? 'Monthly' : `Every ${policy.drill_interval_days} days`} · overdue after ${
              policy.drill_overdue_after_days
            } days`}
          />
          <PolicyRow label="Report" value={`Every ${policy.report_interval_minutes} min from the backup host`} />
        </PolicyColumn>
      </div>
    </Card>
  );
}

/** Read-only notice 2158:11884. */
function ReadOnlyNotice({ runbookUrl }: { runbookUrl: string }) {
  return (
    <div className="flex flex-col gap-1 rounded-[10px] bg-info-bg px-3.5 py-3 text-caption">
      <span className="font-medium text-info">Restores never start from here</span>
      <span className="text-text-primary">
        This page is read-only. To restore to a point in time or run a restore drill, follow {isPath(runbookUrl) ? runbookUrl : DEFAULT_RUNBOOK} on the backup
        host. Drill reports come from infrastructure/backup/restore-drill.sh.
      </span>
    </div>
  );
}
const isPath = (url: string) => !/^https?:\/\//i.test(url);

/** Loading 2157:12369. */
function BackupsSkeleton() {
  return (
    <div role="status" aria-label="Loading backup status" className="flex flex-col gap-4">
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {Array.from({ length: 6 }, (_, i) => (
          <Skeleton key={i} className="h-32 w-full rounded-card" />
        ))}
      </div>
      <Skeleton className="h-16 w-full rounded-lg" />
      <Skeleton className="h-44 w-full rounded-card" />
      <Skeleton className="h-72 w-full rounded-card" />
    </div>
  );
}

// Platform / Backups 2158:11503 (PHASE-9B §10, `view_system_health`, read-only): breadcrumb, header + status pill +
// Read the runbook, stale banner, reasons, six tiles, read-only notice, policy, runs (filters + Load more), drills
// (row → drawer `?drill=`). Polled every 60 s while visible. No action that starts a backup, restore or drill exists.
export function BackupsPage() {
  const [params, setParams] = useSearchParams();
  const kind = BACKUP_RUN_KINDS.find((k) => k === params.get('kind'));
  const status = RUN_STATUSES.find((s) => s === params.get('status'));
  const drillId = params.get('drill');
  const overview = useQuery({
    queryKey: backupKeys.overview,
    queryFn: () => api.admin.backups.overview(),
    refetchInterval: BACKUP_POLL_MS,
  });
  const o = overview.data;
  const runbookUrl = o?.runbook_url ?? DEFAULT_RUNBOOK;
  const update = (patch: Record<string, string | null | undefined>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      if (v === null) next.delete(k);
      else next.set(k, v);
    }
    setParams(next, { replace: true });
  };

  return (
    <>
      <HealthBreadcrumb items={[{ label: 'Integration health', to: '/integration-health' }, { label: 'Backups' }]} />
      <header className="flex flex-col gap-4 sm:flex-row sm:items-center">
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-heading-24 text-text-primary">Backups</h1>
            {o && <HealthStatusBadge status={o.summary.status} />}
          </div>
          <p className="text-body text-text-secondary">
            Base backups, WAL archive and restore drills · read-only, reported by the backup host · times in Asia/Dhaka
          </p>
        </div>
        {o && <RunbookButton url={runbookUrl} />}
      </header>

      {overview.isError && !o ? (
        // Error 2157:12401.
        <Card>
          <div role="alert">
            <Empty
              icon={<AlertTriangle />}
              title="Couldn’t load backup status"
              description="The API didn’t answer. Nothing about the backups themselves changed — try again in a moment."
              action={<Button onClick={() => void overview.refetch()}>Try again</Button>}
            />
          </div>
        </Card>
      ) : !o ? (
        <BackupsSkeleton />
      ) : !o.summary.configured ? (
        // No backups reported yet 2157:12410.
        <>
          <Card>
            <Empty
              icon={<Search />}
              title="No backups reported yet"
              description="The backup host hasn’t sent a report. Set BACKUP_REPORT_TOKEN on the API and the backup host, and start the compose backups profile."
              action={<RunbookButton url={runbookUrl} size="sm" />}
            />
          </Card>
          <ReadOnlyNotice runbookUrl={runbookUrl} />
          <PolicyPanel policy={o.policy} />
        </>
      ) : (
        <>
          {o.summary.stale && <StaleBackupBanner summary={o.summary} policy={o.policy} />}
          {overview.isError && (
            <p role="alert" className="rounded-lg bg-warning-bg px-4 py-3 text-body text-text-primary">
              Couldn’t refresh backup status. Showing the last results.
            </p>
          )}
          <ReasonsBanner overview={o} />
          <Tiles overview={o} />
          <ReadOnlyNotice runbookUrl={runbookUrl} />
          <PolicyPanel policy={o.policy} />
          <BackupRunsSection kind={kind} status={status} onFilter={(p) => update(p)} />
          <RestoreDrillsSection runbookUrl={runbookUrl} onOpen={(id) => update({ drill: id })} />
        </>
      )}
      {drillId && <RestoreDrillDrawer drillId={drillId} onClose={() => update({ drill: null })} />}
    </>
  );
}
