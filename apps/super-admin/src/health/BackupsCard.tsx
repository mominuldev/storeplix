import type { HealthComponent, HealthMetric } from '@storeplix/types';
import { cn } from '@storeplix/ui';
import { ArrowRight } from 'lucide-react';
import { Link } from 'react-router';
import { windowDays } from './backups/format';
import { ComponentIcon, HealthStatusBadge, Sparkline } from './components';
import { HEALTH_STATUS_LABELS, ago, duration, metricTone, metricValue } from './format';

const noteTone = {
  operational: '',
  degraded: 'bg-warning-bg text-warning',
  down: 'bg-danger-bg text-danger',
  unknown: 'bg-surface-subtle text-text-secondary',
} as const;

/** Card rows (PHASE-9B §5): base backup age "8 h ago", WAL lag "18 s" (no "ago"), drill "11 d ago · passed". */
function backupMetricValue(m: HealthMetric, c: HealthComponent): string {
  if (m.value === null) return '—';
  if (m.key === 'wal_lag') return duration(m.value);
  if (m.key === 'last_drill') {
    const result = c.backup?.last_drill_result;
    return result ? `${ago(m.value)} · ${result}` : ago(m.value);
  }
  return metricValue(m);
}

// Backups card (Figma 2157:12177, states 2157:12447): the provider card pattern with the PITR window as the big value
// in place of uptime, three metric rows, the note strip (status_reason) when not operational and "View backups →".
// The whole card links to /integration-health/backups.
export function BackupsCard({ component: c }: { component: HealthComponent }) {
  const reason = c.status_reason ?? (c.status === 'unknown' ? 'No backup report yet' : null);
  return (
    <Link
      to="/integration-health/backups"
      aria-label={`Backups · ${HEALTH_STATUS_LABELS[c.status]} · View backups`}
      className="flex min-w-0 rounded-card outline-none focus-visible:shadow-focus"
    >
      <article
        aria-label={c.name}
        data-status={c.status}
        className={cn(
          'flex min-w-0 flex-1 flex-col gap-3 rounded-card border bg-surface-card p-4 shadow-elevation-1 transition-colors hover:border-brand-600',
          c.status === 'degraded' ? 'border-warning' : c.status === 'down' ? 'border-danger' : 'border-border-default',
        )}
      >
        <div className="flex items-center gap-2.5">
          <ComponentIcon componentKey={c.key} />
          <div className="flex min-w-0 flex-1 flex-col">
            <h3 className="truncate text-body font-semibold text-text-primary">{c.name}</h3>
            <span className="truncate text-caption text-text-muted">{c.subtitle}</span>
          </div>
        </div>
        <div className="flex items-center justify-between gap-2">
          <div className="flex flex-col">
            <span className="text-heading text-text-primary tabular-nums">{windowDays(c.backup?.recovery_window_days)}</span>
            <span className="text-caption text-text-muted">PITR window</span>
          </div>
          <HealthStatusBadge status={c.status} />
        </div>
        <Sparkline component={c} />
        <dl className="flex flex-col gap-1.5 text-caption">
          {c.metrics.map((m) => (
            <div key={m.key} className="flex items-center justify-between gap-2">
              <dt className="truncate text-text-secondary">{m.label}</dt>
              <dd className={cn('shrink-0 font-medium tabular-nums', metricTone[m.tone])}>{backupMetricValue(m, c)}</dd>
            </div>
          ))}
        </dl>
        {c.status !== 'operational' && reason && <p className={cn('rounded-md px-2.5 py-2 text-caption font-medium', noteTone[c.status])}>{reason}</p>}
        <span className="mt-auto flex items-center gap-1 text-caption font-medium text-brand-600">
          View backups <ArrowRight aria-hidden className="size-3.5" />
        </span>
      </article>
    </Link>
  );
}
