import {
  HEALTH_RANGES,
  type AlertRule,
  type HealthComponentGroupBlock,
  type HealthLinks,
  type HealthOverview,
  type HealthRange,
  type HealthSummary,
  type IncidentSummary,
  type QueueHealthBlock,
} from '@storeplix/types';
import { Badge, Button, Card, Skeleton, buttonVariants, cn } from '@storeplix/ui';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ArrowRight, ExternalLink, Search } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { PillTabs } from '../components/PillTabs';
import { Empty } from '../components/States';
import { PageHeader } from '../layout/PageHeader';
import { api } from '../lib/api';
import { useCan } from '../lib/permissions';
import { useToast } from '../lib/toast';
import { BackupsCard } from './BackupsCard';
import { ComponentCard, IncidentStatusBadge } from './components';
import {
  GROUP_SUBTITLES,
  RANGE_LABELS,
  alertRuleLabel,
  clock,
  duration,
  percent,
  queueBar,
  queueTone,
  statusLineTone,
  when,
} from './format';
import { IncidentFormDialog } from './IncidentDialogs';
import { HEALTH_POLL_MS, healthKeys } from './queries';

/** External link styled as a secondary button (Open Sentry / Grafana), new tab, hidden when the URL is null (§9). */
export function ExternalButton({ href, children, size = 'sm' }: { href: string | null | undefined; children: string; size?: 'sm' | 'md' }) {
  if (!href) return null;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={buttonVariants({ variant: 'secondary', size })}>
      {children}
      <ExternalLink aria-hidden className="size-3.5" />
    </a>
  );
}

function SectionTitle({ title, subtitle }: { title: string; subtitle?: string }) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
      <h2 className="text-body-lg font-medium text-text-primary">{title}</h2>
      {subtitle && <span className="text-caption text-text-muted">{subtitle}</span>}
    </div>
  );
}

/** Stale banner 2154:11250 (warning): checks older than 3 minutes. */
export function StaleBanner({ checkedAt }: { checkedAt: string | null }) {
  return (
    <p role="alert" className="flex items-center gap-2.5 rounded-lg bg-warning-bg px-4 py-3 text-body text-text-primary">
      <AlertTriangle aria-hidden className="size-4 shrink-0 text-warning" />
      Health data is delayed{checkedAt ? ` — showing results from ${clock(checkedAt)}` : ''}. Some cards may be out of date.
    </p>
  );
}

// Status banner 2149:10676 (only when something isn't operational): 40 px white icon circle, worst state + cause,
// counts pills, View incident when one is linked.
function StatusBanner({ summary }: { summary: HealthSummary }) {
  const tone = statusLineTone(summary);
  if (tone !== 'degraded' && tone !== 'down') return null;
  const worst = summary.worst;
  const heading = `${tone === 'down' ? 'Outage' : 'Partially degraded'}${worst.length ? ` · ${worst.map((w) => w.name).join(', ')}` : ''}`;
  const detail = worst
    .filter((w) => w.reason)
    .map((w) => `${w.name}: ${w.reason}`)
    .join(' · ');
  return (
    <section
      aria-label="Platform status"
      className={cn('flex flex-col gap-4 rounded-card border px-5 py-[18px] sm:flex-row sm:items-center', tone === 'down' ? 'border-danger bg-danger-bg' : 'border-warning bg-warning-bg')}
    >
      <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-surface-card">
        <AlertTriangle aria-hidden className={cn('size-5', tone === 'down' ? 'text-danger' : 'text-warning')} />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <h2 className="text-body-lg font-medium text-text-primary">{heading}</h2>
        {detail && <p className="text-body text-text-secondary">{detail}</p>}
        <div className="flex flex-wrap gap-1.5">
          <Badge size="sm" tone="success">
            {summary.counts.operational} operational
          </Badge>
          <Badge size="sm" tone={summary.counts.degraded ? 'warning' : 'neutral'}>
            {summary.counts.degraded} degraded
          </Badge>
          <Badge size="sm" tone={summary.counts.down ? 'danger' : 'neutral'}>
            {summary.counts.down} down
          </Badge>
        </div>
      </div>
      {summary.linked_incident_id && (
        <Link to={`/integration-health/incidents/${summary.linked_incident_id}`} className={cn(buttonVariants({ variant: 'secondary' }), 'shrink-0')}>
          View incident
        </Link>
      )}
    </section>
  );
}

function ComponentGroup({ group, range }: { group: HealthComponentGroupBlock; range: HealthRange }) {
  if (group.components.length === 0) return null;
  return (
    <section aria-label={group.name} className="flex flex-col gap-3">
      <SectionTitle
        title={group.name}
        subtitle={
          // PHASE-9B §10 (2157:11287): the platform line names backups when the card is shown.
          group.key === 'platform' && group.components.some((c) => c.key === 'backups')
            ? `${group.components.length} services · app, data, storage and backups`
            : GROUP_SUBTITLES[group.key](group.components.length)
        }
      />
      <div className={cn('grid gap-4 sm:grid-cols-2', group.key === 'platform' ? 'xl:grid-cols-4' : 'xl:grid-cols-3')}>
        {group.components.map((c) =>
          c.key === 'backups' ? <BackupsCard key={c.key} component={c} /> : <ComponentCard key={c.key} component={c} range={range} />,
        )}
      </div>
    </section>
  );
}

function age(seconds: number | null): string {
  return seconds === null ? '—' : duration(seconds);
}

// Queue workers 2149:11015: QUEUE · BACKLOG (bar) · JOBS · OLDEST (amber near, red over 5 min); header pill
// "n over 5 min"; footer failed jobs 24 h. The table scrolls inside the card when narrow.
function QueueWorkersCard({ block }: { block: QueueHealthBlock }) {
  const maxJobs = Math.max(1, ...block.queues.map((q) => q.jobs));
  return (
    <Card className="flex min-w-0 flex-col gap-3.5 p-5">
      <div className="flex items-start gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h3 className="text-body-lg font-medium text-text-primary">Queue workers</h3>
          <span className="text-caption text-text-muted">Live · alert when the oldest job waits over {duration(block.threshold_seconds)}</span>
        </div>
        {block.over_threshold_count > 0 && (
          <Badge size="sm" tone="danger">
            {block.over_threshold_count} over {duration(block.threshold_seconds)}
          </Badge>
        )}
      </div>
      <div className="-mx-5 overflow-x-auto px-5">
        <table className="w-full min-w-[420px] text-left" aria-label="Queue workers">
          <thead>
            <tr className="text-caption font-medium text-text-muted uppercase">
              <th scope="col" className="pb-2 font-medium">
                Queue
              </th>
              <th scope="col" className="pb-2 font-medium">
                Backlog
              </th>
              <th scope="col" className="pb-2 text-right font-medium">
                Jobs
              </th>
              <th scope="col" className="pb-2 text-right font-medium">
                Oldest
              </th>
            </tr>
          </thead>
          <tbody>
            {block.queues.map((q) => (
              <tr key={q.name} data-state={q.state} className="border-t border-border-default">
                <td className="py-2 pr-3">
                  <span className="block text-body font-medium text-text-primary">{q.name}</span>
                  <span className="block text-caption text-text-muted">{q.description}</span>
                </td>
                <td className="w-1/3 py-2 pr-3">
                  <span aria-hidden className="block h-1.5 w-full overflow-hidden rounded-full bg-surface-subtle">
                    <span className={cn('block h-full rounded-full', queueBar[q.state])} style={{ width: `${Math.max(2, (q.jobs / maxJobs) * 100)}%` }} />
                  </span>
                </td>
                <td className="py-2 text-right text-body font-medium text-text-primary tabular-nums">{q.jobs.toLocaleString('en-IN')}</td>
                <td className={cn('py-2 pl-3 text-right text-body tabular-nums', queueTone[q.state])}>{age(q.oldest_job_age_seconds)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-caption text-text-muted">
        Failed jobs · 24 h: {block.failed_jobs_24h.toLocaleString('en-IN')} · each queue retries with its own backoff
      </p>
    </Card>
  );
}

// Alert rules 2150:10861 (read-only): name + condition, OK / Firing · {component} / No data; Open Sentry.
function AlertRulesCard({ rules, links }: { rules: AlertRule[]; links: HealthLinks }) {
  const firing = rules.filter((r) => r.state === 'firing').length;
  return (
    <Card className="flex min-w-0 flex-col gap-3.5 self-start p-5">
      <div className="flex items-start gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h3 className="text-body-lg font-medium text-text-primary">Alert rules</h3>
          <span className="text-caption text-text-muted">Read-only · thresholds are set in config</span>
        </div>
        {firing > 0 && (
          <Badge size="sm" tone="danger">
            {firing} firing
          </Badge>
        )}
      </div>
      <ul aria-label="Alert rules">
        {rules.map((r) => {
          const s = alertRuleLabel(r);
          return (
            <li key={r.key} data-state={r.state} className="flex items-center gap-3 border-t border-border-default py-2">
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-body font-medium text-text-primary">{r.name}</span>
                <span className="text-caption text-text-muted">{r.condition}</span>
              </span>
              <Badge size="sm" tone={s.tone} className="max-w-[50%] truncate">
                {s.label}
              </Badge>
            </li>
          );
        })}
      </ul>
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 text-caption text-text-muted">
          Firing alerts open an incident and email the on-call admins. Exceptions go to Sentry.
        </p>
        <ExternalButton href={links.grafana_url}>Open Grafana</ExternalButton>
        <ExternalButton href={links.sentry_url}>Open Sentry</ExternalButton>
      </div>
    </Card>
  );
}

const dotTone = { investigating: 'bg-warning', identified: 'bg-warning', monitoring: 'bg-info', resolved: 'bg-success' } as const;

// Incidents 2149:11070: last 7 days, newest first; Full history →; stats incidents · 7 days, MTTR, uptime · 30 d.
function RecentIncidentsCard({ overview }: { overview: HealthOverview }) {
  const items: IncidentSummary[] = overview.recent_incidents;
  const s = overview.incident_stats;
  return (
    <Card className="flex flex-col gap-4 p-5">
      <div className="flex items-start gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h2 className="text-body-lg font-medium text-text-primary">Incidents</h2>
          <span className="text-caption text-text-muted">Last 7 days · opened by alert rules or by an admin</span>
        </div>
        <Link to="/integration-health/incidents" className="flex items-center gap-1 text-body font-medium text-brand-600 hover:underline">
          Full history <ArrowRight aria-hidden className="size-4" />
        </Link>
      </div>
      {items.length === 0 ? (
        <p className="rounded-lg bg-surface-subtle px-4 py-3 text-body text-text-secondary">No incidents in the last 7 days.</p>
      ) : (
        <ol aria-label="Recent incidents" className="flex flex-col">
          {items.map((i, idx) => (
            <li key={i.id} className="relative flex gap-3 pb-4 last:pb-0">
              {idx < items.length - 1 && <span aria-hidden className="absolute top-4 bottom-0 left-[5px] w-px bg-border-default" />}
              <span aria-hidden className={cn('relative mt-1 size-3 shrink-0 rounded-full', dotTone[i.status])} />
              <Link to={`/integration-health/incidents/${i.id}`} className="flex min-w-0 flex-1 flex-col gap-0.5 rounded-md outline-none focus-visible:shadow-focus">
                <span className="flex items-start gap-2">
                  <span className="min-w-0 flex-1 text-body font-semibold text-text-primary hover:underline">{i.title}</span>
                  <IncidentStatusBadge status={i.status} />
                </span>
                <span className="text-caption text-text-muted">
                  {when(i.started_at)} · {i.status === 'resolved' ? duration(i.duration_seconds) : `Ongoing · ${duration(i.duration_seconds)}`}
                </span>
                {i.last_update && <span className="text-body text-text-secondary">{i.last_update}</span>}
              </Link>
            </li>
          ))}
        </ol>
      )}
      <dl className="grid gap-3 sm:grid-cols-3">
        {[
          { label: 'Incidents · 7 days', value: `${s.incidents_7d} · ${overview.summary.open_incidents_count} ongoing` },
          { label: 'Mean time to resolve', value: duration(s.mean_time_to_resolve_seconds_7d) },
          { label: 'Platform uptime · 30 d', value: percent(s.platform_uptime_percent_30d) },
        ].map((t) => (
          <div key={t.label} className="flex flex-col gap-0.5 rounded-lg bg-surface-subtle px-4 py-3">
            <dt className="text-caption text-text-muted">{t.label}</dt>
            <dd className="text-body font-semibold text-text-primary tabular-nums">{t.value}</dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}

/** Loading 2154:11202: skeleton cards in the page's layout. */
function HealthSkeleton() {
  return (
    <div role="status" aria-label="Loading health data" className="flex flex-col gap-4">
      <Skeleton className="h-6 w-48" />
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {Array.from({ length: 8 }, (_, i) => (
          <Skeleton key={i} className="h-56 w-full rounded-card" />
        ))}
      </div>
    </div>
  );
}

function rangeFromParam(v: string | null): HealthRange {
  return HEALTH_RANGES.find((r) => r === v) ?? '24h';
}

// Platform / Integration health · Phase 9a 2149:10653 (§9, `view_system_health`): range tabs, Open incident
// (`manage_incidents`), stale + status banners, four component groups, queue workers, alert rules, recent incidents.
// Refetched every 60 s while visible.
export function IntegrationHealthPage() {
  const can = useCan();
  const canManage = can('manage_incidents');
  const navigate = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const range = rangeFromParam(params.get('range'));
  const [opening, setOpening] = useState(false);
  const overview = useQuery({
    queryKey: healthKeys.overview(range),
    queryFn: () => api.admin.health.overview(range),
    placeholderData: keepPreviousData,
    refetchInterval: HEALTH_POLL_MS,
  });
  const o = overview.data;
  const setRange = (r: HealthRange) => {
    const next = new URLSearchParams(params);
    if (r === '24h') next.delete('range');
    else next.set('range', r);
    setParams(next, { replace: true });
  };
  const noChecks = !!o && o.summary.checked_at === null;

  return (
    <>
      <PageHeader
        title="Integration health"
        subtitle={
          o?.summary.checked_at
            ? `Platform services and providers across all shops · checked every minute · updated ${when(o.summary.checked_at)}`
            : 'Platform services and providers across all shops · checked every minute'
        }
        actions={
          <>
            <PillTabs aria-label="Range" value={range} onChange={setRange} items={HEALTH_RANGES.map((r) => ({ value: r, label: RANGE_LABELS[r] }))} />
            {canManage && <Button onClick={() => setOpening(true)}>Open incident</Button>}
          </>
        }
      />
      {overview.isError && !o ? (
        <Card>
          <div role="alert">
            <Empty
              icon={<AlertTriangle />}
              title="Couldn’t load health data"
              description="The health service didn’t answer. We retry every minute."
              action={
                <Button variant="secondary" onClick={() => void overview.refetch()}>
                  Try again
                </Button>
              }
            />
          </div>
        </Card>
      ) : !o ? (
        <HealthSkeleton />
      ) : noChecks ? (
        <Card>
          <Empty
            icon={<Search />}
            title="No health checks yet"
            description="Checks start within a minute of the first deploy. Cards fill in as results arrive."
            action={
              <Button variant="secondary" onClick={() => void overview.refetch()}>
                Refresh
              </Button>
            }
          />
        </Card>
      ) : (
        <>
          {o.summary.stale && <StaleBanner checkedAt={o.summary.checked_at} />}
          {overview.isError && (
            <p role="alert" className="rounded-lg bg-warning-bg px-4 py-3 text-body text-text-primary">
              Couldn’t refresh health data. Showing the last results.
            </p>
          )}
          <StatusBanner summary={o.summary} />
          {o.groups.map((g) => (
            <ComponentGroup key={g.key} group={g} range={o.range} />
          ))}
          <section aria-label="Queues & alerts" className="flex flex-col gap-3">
            <SectionTitle title="Queues & alerts" subtitle={`${o.queues.queues.length} queue workers on Redis · thresholds that open incidents`} />
            <div className="grid gap-4 xl:grid-cols-2">
              <QueueWorkersCard block={o.queues} />
              <AlertRulesCard rules={o.alert_rules} links={o.links} />
            </div>
          </section>
          <RecentIncidentsCard overview={o} />
        </>
      )}
      {opening && (
        <IncidentFormDialog
          onClose={() => setOpening(false)}
          onDone={(incident) => {
            setOpening(false);
            toast(`${incident.reference} opened. On-call admins were emailed.`);
            qc.setQueryData(healthKeys.incident(incident.id), incident);
            void qc.invalidateQueries({ queryKey: healthKeys.all });
            navigate(`/integration-health/incidents/${incident.id}`);
          }}
        />
      )}
    </>
  );
}
