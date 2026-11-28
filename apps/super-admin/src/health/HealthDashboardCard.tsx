import type { HealthSummaryRow } from '@storeplix/types';
import { Card, Skeleton, cn } from '@storeplix/ui';
import { Link } from 'react-router';
import { healthDot, percent } from './format';
import { useHealthSummary } from './queries';

const valueTone = { operational: 'text-text-primary', degraded: 'text-warning', down: 'text-danger', unknown: 'text-text-muted' } as const;

function rowValue(r: HealthSummaryRow): string {
  const uptime = r.uptime_percent_24h === null ? 'No data' : percent(r.uptime_percent_24h);
  if (r.status === 'operational' || r.status === 'unknown' || !r.reason) return uptime;
  return `${uptime} · ${r.reason}`;
}

// Dashboard card 15:490 built as 2154:11511 (§9): "Integration health" + "Last 24 h", ≤ 6 rows from
// `summary.highlights` (non-operational first, amber/red value + reason); the whole card links to /integration-health.
export function HealthDashboardCard() {
  const health = useHealthSummary();
  if (!health.enabled) return null;
  const rows = health.data?.highlights ?? [];
  return (
    <Card className="h-fit">
      <Link
        to="/integration-health"
        aria-label="Integration health · last 24 h"
        className="flex flex-col gap-4 rounded-card px-6 py-6 outline-none hover:bg-surface-subtle focus-visible:shadow-focus"
      >
        <span className="flex items-baseline justify-between gap-3">
          <span className="text-heading text-text-primary">Integration health</span>
          <span className="text-caption text-text-muted">Last 24 h</span>
        </span>
        {health.isPending ? (
          <span className="flex flex-col gap-3">
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-2/3" />
          </span>
        ) : health.isError ? (
          <span className="text-body text-text-secondary">Couldn’t load health data. Open the page for details.</span>
        ) : rows.length === 0 ? (
          <span className="text-body text-text-secondary">No health checks yet. Cards fill in as results arrive.</span>
        ) : (
          <ul aria-label="Integration health" className="flex flex-col gap-3">
            {rows.map((r) => (
              <li key={r.key} data-status={r.status} className="flex items-center gap-2.5 text-body">
                <span aria-hidden className={cn('size-2 shrink-0 rounded-full', healthDot[r.status])} />
                <span className="min-w-0 flex-1 truncate text-text-primary">{r.name}</span>
                <span className={cn('shrink-0 tabular-nums', valueTone[r.status])}>{rowValue(r)}</span>
              </li>
            ))}
          </ul>
        )}
        {health.data?.stale && <span className="text-caption text-warning">Health data is delayed — some rows may be out of date.</span>}
      </Link>
    </Card>
  );
}
