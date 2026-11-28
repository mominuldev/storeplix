import { isApiError } from '@storeplix/api-client';
import { INCIDENT_CAUSE_LABELS, INCIDENT_LIMITS, INCIDENT_STATUSES, type Incident, type IncidentMetrics, type IncidentUpdate } from '@storeplix/types';
import { Badge, BarChart, Button, Card, LineChart, Skeleton, Stepper, cn, type StepperStep } from '@storeplix/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Clock, Search, Truck, Users } from 'lucide-react';
import { useState } from 'react';
import { useParams } from 'react-router';
import { Empty, ErrorState } from '../components/States';
import { api } from '../lib/api';
import { errorMessage } from '../lib/errors';
import { roleLabel } from '../lib/permissions';
import { useToast } from '../lib/toast';
import { ComponentIcon, HealthBreadcrumb, HealthStatusBadge, IncidentStatusBadge, SeverityBadge, StatCard } from './components';
import { INCIDENT_STATUS_HINTS, INCIDENT_STATUS_LABELS, SEVERITY_OPTIONS, clock, duration, incidentStatusTone, initials, ms, percent, when } from './format';
import { IncidentFormDialog, PostUpdateDialog, ResolveDialog } from './IncidentDialogs';
import { healthKeys } from './queries';

type DialogKind = 'update' | 'resolve' | 'edit' | null;

function openedBy(i: Incident): string {
  if (i.source === 'alert') return `Opened by alert “${i.alert_rule?.name ?? 'Alert'}”`;
  return `Opened by ${i.opened_by?.name ?? 'an admin'}`;
}

// Status stepper 2151:11624: Investigating → Identified → Monitoring → Resolved; who/when per reached step.
function steps(i: Incident): StepperStep[] {
  const currentIdx = INCIDENT_STATUSES.indexOf(i.status);
  return INCIDENT_STATUSES.map((status, idx) => {
    const step = i.steps.find((s) => s.status === status);
    const who = step?.reached_at ? (step.by?.name ?? 'System') : null;
    const isCurrent = status === i.status && status !== 'resolved';
    const done = idx < currentIdx || i.status === 'resolved';
    if (isCurrent) return { title: INCIDENT_STATUS_LABELS[status], hint: `Current · ${clock(step?.reached_at)}${who ? ` · ${who}` : ''}`, state: 'current' };
    if (done && step?.reached_at) return { title: INCIDENT_STATUS_LABELS[status], hint: `Done · ${clock(step.reached_at)} · ${who}`, state: 'done' };
    if (done) return { title: INCIDENT_STATUS_LABELS[status], hint: 'Skipped', state: 'done' };
    return { title: INCIDENT_STATUS_LABELS[status], hint: INCIDENT_STATUS_HINTS[status], state: 'upcoming' };
  });
}

function UpdateKindBadge({ u }: { u: IncidentUpdate }) {
  if (u.kind === 'note')
    return (
      <Badge size="sm" tone="neutral">
        Note
      </Badge>
    );
  if (u.kind === 'update')
    return (
      <Badge size="sm" tone="brand">
        Update
      </Badge>
    );
  return (
    <Badge size="sm" tone={incidentStatusTone[u.status]}>
      {INCIDENT_STATUS_LABELS[u.status]}
    </Badge>
  );
}

// Timeline 2151:11917: newest first; initials avatar, author or System, role · time, kind pill, plain-text body (escaped,
// line breaks kept); inline "Add an internal note" + Post note (`manage_incidents`, allowed after resolve).
function Timeline({ incident, onNoteAdded }: { incident: Incident; onNoteAdded: (i: Incident) => void }) {
  const [note, setNote] = useState('');
  const mutation = useMutation({
    mutationFn: () => api.admin.incidents.addNote(incident.id, { body: note.trim() }),
    onSuccess: (i) => {
      setNote('');
      onNoteAdded(i);
    },
  });
  const items = [...incident.updates].reverse();
  const tooLong = note.trim().length > INCIDENT_LIMITS.bodyMax;
  return (
    <Card className="flex min-w-0 flex-col gap-4 p-5">
      <div className="flex items-start gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h2 className="text-body-lg font-medium text-text-primary">Timeline</h2>
          <span className="text-caption text-text-muted">Internal updates and status changes · newest first</span>
        </div>
        <Badge size="sm" tone="neutral">
          {items.length} update{items.length === 1 ? '' : 's'}
        </Badge>
      </div>
      <ol aria-label="Timeline" className="flex flex-col">
        {items.map((u, idx) => {
          const name = u.author?.name ?? 'System';
          const role = u.author ? roleLabel[u.author.platform_role] : incident.alert_rule ? `Alert · ${incident.alert_rule.name}` : 'Automatic';
          return (
            <li key={u.id} className="relative flex gap-3 pb-5 last:pb-0">
              {idx < items.length - 1 && <span aria-hidden className="absolute top-9 bottom-0 left-4 w-px bg-border-default" />}
              <span aria-hidden className="relative flex size-8 shrink-0 items-center justify-center rounded-full bg-brand-50 text-caption font-medium text-brand-700">
                {u.author ? initials(u.author.name) : 'SY'}
              </span>
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="text-body font-semibold text-text-primary">{name}</span>
                  <span className="min-w-0 flex-1 text-caption text-text-muted">
                    {role} · {when(u.created_at)}
                  </span>
                  <UpdateKindBadge u={u} />
                </div>
                <p className="text-body break-words whitespace-pre-wrap text-text-secondary">{u.body}</p>
              </div>
            </li>
          );
        })}
      </ol>
      {incident.can.note && (
        <form
          className="flex flex-col gap-2 rounded-lg border border-border-default p-2 sm:flex-row sm:items-center"
          onSubmit={(e) => {
            e.preventDefault();
            if (note.trim().length >= INCIDENT_LIMITS.noteMin && !tooLong) mutation.mutate();
          }}
        >
          <label className="sr-only" htmlFor="incident-note">
            Add an internal note
          </label>
          <input
            id="incident-note"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Add an internal note — visible to the Storeplix team only"
            aria-invalid={tooLong ? true : undefined}
            className="min-w-0 flex-1 bg-transparent px-2 py-1.5 text-body text-text-primary outline-none placeholder:text-text-muted"
          />
          <Button type="submit" variant="secondary" size="sm" loading={mutation.isPending} disabled={note.trim().length < INCIDENT_LIMITS.noteMin || tooLong}>
            Post note
          </Button>
        </form>
      )}
      {(mutation.isError || tooLong) && (
        <p role="alert" className="text-caption text-danger">
          {tooLong ? `Keep notes under ${INCIDENT_LIMITS.bodyMax.toLocaleString('en-IN')} characters.` : errorMessage(mutation.error)}
        </p>
      )}
    </Card>
  );
}

function DetailRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-3">
      <dt className="text-caption text-text-secondary">{label}</dt>
      <dd className="text-right text-caption font-medium text-text-primary">{value}</dd>
    </div>
  );
}

// Details 2151:12223 + Edit details; Affected components 2151:12267.
function DetailsCard({ incident: i, onEdit }: { incident: Incident; onEdit?: () => void }) {
  const last = i.updates.filter((u) => u.kind !== 'note').at(-1);
  return (
    <Card className="flex flex-col gap-4 p-5">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-body-lg font-medium text-text-primary">Details</h2>
        <SeverityBadge severity={i.severity} />
      </div>
      <dl className="flex flex-col gap-2 rounded-lg bg-surface-subtle px-3.5 py-3">
        <DetailRow label="Severity" value={SEVERITY_OPTIONS[i.severity].detail} />
        <DetailRow label="Opened by" value={i.source === 'alert' ? `Alert · ${i.alert_rule?.name ?? ''}` : (i.opened_by?.name ?? '—')} />
        <DetailRow label="Owner" value={i.owner?.name ?? 'No owner'} />
        <DetailRow label="Started" value={when(i.started_at)} />
        <DetailRow label="Last update" value={last ? `${clock(last.created_at)} · ${last.author?.name ?? 'System'}` : '—'} />
        <DetailRow label="Resolved" value={i.resolved_at ? when(i.resolved_at) : '—'} />
        {i.impact_ended_at && <DetailRow label="Impact ended" value={when(i.impact_ended_at)} />}
        {i.cause && <DetailRow label="Cause" value={INCIDENT_CAUSE_LABELS[i.cause]} />}
        {i.alert_cleared_at && <DetailRow label="Alert cleared" value={when(i.alert_cleared_at)} />}
      </dl>
      {onEdit && (
        <Button variant="secondary" size="sm" fullWidth onClick={onEdit}>
          Edit details
        </Button>
      )}
    </Card>
  );
}

const dot = { operational: 'bg-success', degraded: 'bg-warning', down: 'bg-danger', unknown: 'bg-text-muted' } as const;

function AffectedCard({ incident }: { incident: Incident }) {
  return (
    <Card className="flex flex-col gap-3 p-5">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-body-lg font-medium text-text-primary">Affected components</h2>
        <Badge size="sm" tone="neutral">
          {incident.components.length}
        </Badge>
      </div>
      <ul aria-label="Affected components" className="flex flex-col gap-2">
        {incident.components.map((c) => (
          <li key={c.key} className="flex items-center gap-2.5 text-body">
            <span aria-hidden className={cn('size-2 shrink-0 rounded-full', dot[c.status])} />
            <span className="min-w-0 flex-1 truncate text-text-secondary">{c.name}</span>
            <HealthStatusBadge status={c.status} />
          </li>
        ))}
      </ul>
    </Card>
  );
}

function nearestIndex(points: { at: string }[], iso: string): number {
  const t = new Date(iso).getTime();
  let best = -1;
  let diff = Infinity;
  points.forEach((p, i) => {
    const d = Math.abs(new Date(p.at).getTime() - t);
    if (d < diff) {
      diff = d;
      best = i;
    }
  });
  return best;
}

function ChartCard({ title, subtitle, value, children }: { title: string; subtitle: string; value: string; children: React.ReactNode }) {
  return (
    <Card className="flex min-w-0 flex-col gap-4 p-5">
      <div className="flex items-start gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h2 className="text-body-lg font-medium text-text-primary">{title}</h2>
          <span className="text-caption text-text-muted">{subtitle}</span>
        </div>
        <div className="flex flex-col items-end">
          <span className="text-heading text-danger tabular-nums">{value}</span>
          <span className="text-caption text-text-muted">now</span>
        </div>
      </div>
      {children}
    </Card>
  );
}

// Charts 2151:11689: error rate (bars, red from the incident start) and p95 latency (line + normal / threshold
// dashed lines, marker at the incident start), last 6 h of 5-minute samples.
function Charts({ metrics: m }: { metrics: IncidentMetrics }) {
  const start = nearestIndex(m.points, m.started_at);
  const labels = m.points.map((p) => clock(p.at));
  const name = m.component?.name ?? 'Component';
  return (
    <div className="grid gap-4 xl:grid-cols-2">
      <ChartCard title="Error rate" subtitle={`${name} · last 6 h · 5 min samples · incident opened ${clock(m.started_at)}`} value={percent(m.current_error_rate_percent)}>
        <BarChart
          caption={`${name} error rate`}
          height={180}
          ticks={2}
          maxXLabels={6}
          formatValue={(n) => `${Number(n.toFixed(2))}%`}
          bars={m.points.map((p, i) => ({ label: labels[i]!, value: p.error_rate_percent, tone: start >= 0 && i >= start ? 'danger' : 'soft', note: 'No data' }))}
        />
        {m.error_rate_threshold_percent !== null && <p className="text-caption text-warning">Alert threshold {percent(m.error_rate_threshold_percent)}</p>}
      </ChartCard>
      <ChartCard title="p95 latency" subtitle={`${name} · last 6 h · 5 min samples`} value={ms(m.current_p95_ms)}>
        <LineChart
          caption={`${name} p95 latency`}
          height={180}
          ticks={2}
          maxXLabels={6}
          labels={labels}
          highlightIndex={start >= 0 ? start : null}
          formatValue={(n) => ms(n)}
          series={[
            { name: 'p95', values: m.points.map((p) => p.p95_ms), tone: 'brand', area: true },
            ...(m.normal_p95_ms !== null ? [{ name: 'Normal', values: m.points.map(() => m.normal_p95_ms), tone: 'success' as const, dashed: true }] : []),
            ...(m.p95_threshold_ms !== null ? [{ name: 'Threshold', values: m.points.map(() => m.p95_threshold_ms), tone: 'warning' as const, dashed: true }] : []),
          ]}
        />
        <p className="text-caption text-text-muted">
          {m.normal_p95_ms !== null && <span className="text-success">Normal {ms(m.normal_p95_ms)}</span>}
          {m.p95_threshold_ms !== null && <span className="text-warning"> · Threshold {ms(m.p95_threshold_ms)}</span>}
        </p>
      </ChartCard>
    </div>
  );
}

// Incident detail 2151:11595 (§7.1, §9; `view_system_health`; actions `manage_incidents` via `incident.can`).
export function IncidentDetailPage() {
  const { id = '' } = useParams();
  const qc = useQueryClient();
  const toast = useToast();
  const [dialog, setDialog] = useState<DialogKind>(null);
  const incident = useQuery({ queryKey: healthKeys.incident(id), queryFn: () => api.admin.incidents.get(id), retry: false });
  const metrics = useQuery({ queryKey: healthKeys.metrics(id), queryFn: () => api.admin.incidents.metrics(id), enabled: incident.isSuccess, retry: false });
  const i = incident.data;

  const crumbs = [
    { label: 'Integration health', to: '/integration-health' },
    { label: 'Incidents', to: '/integration-health/incidents' },
  ];
  if (incident.isError) {
    const missing = isApiError(incident.error) && incident.error.status === 404;
    return (
      <>
        <HealthBreadcrumb items={[...crumbs, { label: 'Incident' }]} />
        <Card>
          {missing ? (
            <Empty icon={<Search />} title="This incident doesn’t exist" description="It may have been opened on another environment. Go back to the incident list." />
          ) : (
            <ErrorState error={incident.error} onRetry={() => void incident.refetch()} />
          )}
        </Card>
      </>
    );
  }
  if (!i) {
    return (
      <div role="status" aria-label="Loading incident" className="flex flex-col gap-4">
        <Skeleton className="h-5 w-64" />
        <Skeleton className="h-16 w-full rounded-card" />
        <Skeleton className="h-28 w-full rounded-card" />
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {Array.from({ length: 4 }, (_, k) => (
            <Skeleton key={k} className="h-32 w-full rounded-card" />
          ))}
        </div>
      </div>
    );
  }

  const applied = (next: Incident, message: string) => {
    setDialog(null);
    qc.setQueryData(healthKeys.incident(next.id), next);
    void qc.invalidateQueries({ queryKey: healthKeys.incidents, predicate: (q) => q.queryKey[3] === 'list' });
    void qc.invalidateQueries({ queryKey: healthKeys.summary });
    void qc.invalidateQueries({ queryKey: ['admin', 'observability', 'overview'] });
    toast(message);
  };
  const reload = () => incident.refetch();
  const resolved = i.status === 'resolved';
  const m = metrics.data;
  const firstKey = i.components[0]?.key;
  const p95Ratio = m?.current_p95_ms && m.normal_p95_ms ? m.current_p95_ms / m.normal_p95_ms : null;

  return (
    <>
      <HealthBreadcrumb items={[...crumbs, { label: i.reference }]} />
      <div className="flex flex-col gap-4 lg:flex-row lg:items-center">
        <div className="flex min-w-0 flex-1 items-start gap-4">
          {firstKey && !firstKey.startsWith('queue:') ? <ComponentIcon componentKey={firstKey} className="size-14 rounded-full" /> : null}
          <div className="flex min-w-0 flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-heading-24 break-words text-text-primary">{i.title}</h1>
              <IncidentStatusBadge status={i.status} />
              <SeverityBadge severity={i.severity} />
            </div>
            <p className="text-body text-text-secondary">
              {[
                i.reference,
                i.components.map((c) => c.name).join(', '),
                `${openedBy(i)} ${when(i.started_at).replace(/^Today/, 'today').replace(/^Yesterday/, 'yesterday')}`,
                resolved ? `Lasted ${duration(i.duration_seconds)}` : `Ongoing ${duration(i.duration_seconds)}`,
                `Owner ${i.owner?.name ?? '—'}`,
              ].join(' · ')}
            </p>
          </div>
        </div>
        {!resolved && (i.can.resolve || i.can.update) && (
          <div className="flex shrink-0 gap-3">
            {i.can.resolve && (
              <Button variant="secondary" onClick={() => setDialog('resolve')}>
                Resolve incident
              </Button>
            )}
            {i.can.update && <Button onClick={() => setDialog('update')}>Post update</Button>}
          </div>
        )}
      </div>

      <Card className="flex flex-col gap-4 p-5">
        <div className="flex flex-wrap items-start gap-3">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <h2 className="text-body-lg font-medium text-text-primary">Incident status</h2>
            <span className="text-caption text-text-muted">Updates are internal to the Storeplix team. Moving the status forward posts a timeline update.</span>
          </div>
          {i.time_to_identify_seconds !== null && (
            <span className="flex items-center gap-1.5 text-caption text-text-secondary">
              <Clock aria-hidden className="size-4" /> Time to identify {duration(i.time_to_identify_seconds)}
            </span>
          )}
        </div>
        <Stepper label="Incident status" steps={steps(i)} />
      </Card>

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard icon={<Users />} label="Affected components" value={i.components.length} hint={i.components.map((c) => c.name).join(' · ')} />
        <StatCard
          icon={<Truck />}
          tone="warning"
          label="Duration"
          value={duration(i.duration_seconds)}
          hint={resolved ? `Since ${clock(i.started_at)} · resolved` : `Since ${clock(i.started_at)} · ongoing`}
          hintTone={resolved ? 'success' : 'warning'}
        />
        <StatCard
          icon={<Clock />}
          tone="danger"
          label="p95 latency"
          value={ms(m?.current_p95_ms)}
          hint={m?.normal_p95_ms != null ? `Normal ${ms(m.normal_p95_ms)}${p95Ratio && p95Ratio >= 1.5 ? ` · ${Math.round(p95Ratio)}× slower` : ''}` : 'No baseline yet'}
          hintTone="danger"
        />
        <StatCard
          icon={<AlertTriangle />}
          tone="danger"
          label="Error rate"
          value={percent(m?.current_error_rate_percent)}
          hint={m?.error_rate_threshold_percent != null ? `Alert threshold ${percent(m.error_rate_threshold_percent)}` : undefined}
          hintTone="danger"
        />
      </div>

      {metrics.isError ? (
        <Card>
          <ErrorState title="Couldn’t load the incident charts" error={metrics.error} onRetry={() => void metrics.refetch()} />
        </Card>
      ) : !m ? (
        <div className="grid gap-4 xl:grid-cols-2">
          <Skeleton className="h-64 w-full rounded-card" />
          <Skeleton className="h-64 w-full rounded-card" />
        </div>
      ) : m.points.length > 0 && m.component ? (
        <Charts metrics={m} />
      ) : null}

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_380px]">
        <Timeline incident={i} onNoteAdded={(next) => applied(next, 'Note added.')} />
        <div className="flex flex-col gap-4 self-start">
          <DetailsCard incident={i} onEdit={i.can.edit && !resolved ? () => setDialog('edit') : undefined} />
          <AffectedCard incident={i} />
        </div>
      </div>

      {dialog === 'update' && (
        <PostUpdateDialog
          incident={i}
          onClose={() => setDialog(null)}
          onReload={reload}
          onDone={(next) => applied(next, `Update posted. ${next.reference} is now ${INCIDENT_STATUS_LABELS[next.status]}.`)}
        />
      )}
      {dialog === 'resolve' && (
        <ResolveDialog incident={i} onClose={() => setDialog(null)} onReload={reload} onDone={(next) => applied(next, `${next.reference} resolved.`)} />
      )}
      {dialog === 'edit' && (
        <IncidentFormDialog incident={i} onClose={() => setDialog(null)} onReload={reload} onDone={(next) => applied(next, 'Details saved.')} />
      )}
    </>
  );
}
