import { INCIDENT_SEVERITIES, type IncidentSummary, type IncidentTab } from '@storeplix/types';
import { Button, Card, DataTable, type DataTableColumn } from '@storeplix/ui';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ChevronRight, Clock, Search, Truck, Users } from 'lucide-react';
import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { PillTabs } from '../components/PillTabs';
import { Empty, ErrorState, LoadingRows } from '../components/States';
import { PageHeader } from '../layout/PageHeader';
import { api } from '../lib/api';
import { useCan } from '../lib/permissions';
import { useToast } from '../lib/toast';
import { HealthBreadcrumb, IncidentStatusBadge, StatCard } from './components';
import { SEVERITY_SHORT, duration, percent, when } from './format';
import { IncidentFormDialog } from './IncidentDialogs';
import { healthKeys } from './queries';

const TABS: IncidentTab[] = ['all', 'ongoing', 'resolved'];
const TAB_LABEL: Record<IncidentTab, string> = { all: 'All', ongoing: 'Ongoing', resolved: 'Resolved' };
const PER_PAGE = 25;

// Platform / Incidents 2152:11027 (§7.2, §9; `view_system_health`): breadcrumb, Open incident (`manage_incidents`),
// stat tiles 2152:11091, status + severity tabs 2152:11443, table 2152:11460 (row opens the detail), Load more (cursor).
export function IncidentsPage() {
  const can = useCan();
  const canManage = can('manage_incidents');
  const navigate = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const tab = TABS.find((t) => t === params.get('status')) ?? 'all';
  const severity = INCIDENT_SEVERITIES.find((s) => s === params.get('severity'));
  const [opening, setOpening] = useState(false);
  const filters = { tab, severity, per_page: PER_PAGE };
  const list = useInfiniteQuery({
    queryKey: healthKeys.incidentList(filters),
    queryFn: ({ pageParam }) => api.admin.incidents.list({ ...filters, cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.meta.next_cursor ?? undefined,
  });
  const update = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) {
      if (v === null) next.delete(k);
      else next.set(k, v);
    }
    setParams(next, { replace: true });
  };
  const first = list.data?.pages[0]?.meta;
  const rows = list.data?.pages.flatMap((p) => p.data) ?? [];
  const stats = first?.stats;
  const filtered = tab !== 'all' || !!severity;
  const total = severity ? undefined : first?.counts[tab];

  const columns: DataTableColumn<IncidentSummary>[] = [
    {
      key: 'incident',
      header: 'Incident',
      mobileLabel: false,
      cell: (i) => (
        <span className="flex min-w-0 flex-col">
          <span className="truncate text-body font-medium text-text-primary">{i.title}</span>
          <span className="truncate text-caption text-text-muted">
            {i.reference} · {i.components.map((c) => c.name).join(', ')}
          </span>
        </span>
      ),
    },
    { key: 'severity', header: 'Severity', width: 90, cell: (i) => <span className="text-body text-text-secondary">{SEVERITY_SHORT[i.severity]}</span> },
    { key: 'started', header: 'Started', width: 150, cell: (i) => <span className="text-body text-text-secondary">{when(i.started_at)}</span> },
    { key: 'duration', header: 'Duration', width: 110, cell: (i) => <span className="text-body text-text-primary tabular-nums">{duration(i.duration_seconds)}</span> },
    { key: 'owner', header: 'Owner', width: 150, cell: (i) => <span className="truncate text-body text-text-secondary">{i.owner?.name ?? 'System'}</span> },
    { key: 'status', header: 'Status', width: 120, cell: (i) => <IncidentStatusBadge status={i.status} /> },
  ];

  const state = list.isError ? (
    <ErrorState error={list.error} onRetry={() => void list.refetch()} />
  ) : list.isPending ? (
    <LoadingRows label="Loading incidents" />
  ) : rows.length === 0 ? (
    filtered ? (
      <Empty
        icon={<Search />}
        title={severity ? `No ${SEVERITY_SHORT[severity]} incidents` : tab === 'ongoing' ? 'No ongoing incidents' : 'No resolved incidents'}
        description="Nothing matches these filters."
        action={
          <Button variant="secondary" onClick={() => update({ status: null, severity: null })}>
            Clear filters
          </Button>
        }
      />
    ) : (
      <Empty
        icon={<Search />}
        title="No incidents yet"
        description="Alert rules open one automatically when something breaks. You can also open one by hand."
        action={canManage ? <Button onClick={() => setOpening(true)}>Open incident</Button> : undefined}
      />
    )
  ) : undefined;

  const bySeverity = stats?.incidents_30d_by_severity;
  return (
    <>
      <HealthBreadcrumb items={[{ label: 'Integration health', to: '/integration-health' }, { label: 'Incidents' }]} />
      <PageHeader
        title="Incidents"
        subtitle="Opened by alert rules or by an admin · newest first"
        actions={canManage ? <Button onClick={() => setOpening(true)}>Open incident</Button> : undefined}
      />
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard
          icon={<Users />}
          label="Ongoing"
          value={stats ? stats.ongoing.toLocaleString('en-IN') : '—'}
          hint="Open incidents right now"
        />
        <StatCard
          icon={<Truck />}
          tone="warning"
          label="Incidents · 30 days"
          value={stats ? stats.incidents_30d.toLocaleString('en-IN') : '—'}
          hint={bySeverity ? INCIDENT_SEVERITIES.map((s) => `${bySeverity[s]} ${SEVERITY_SHORT[s]}`).join(' · ') : undefined}
        />
        <StatCard icon={<Clock />} tone="danger" label="Mean time to resolve" value={duration(stats?.mean_time_to_resolve_seconds_30d)} hint="Last 30 days" />
        <StatCard icon={<AlertTriangle />} tone="danger" label="Uptime · 30 days" value={percent(stats?.uptime_percent_30d)} hint="API and storefront, from health checks" />
      </div>
      <div className="flex flex-wrap gap-3">
        <PillTabs
          aria-label="Status"
          value={tab}
          onChange={(t) => update({ status: t === 'all' ? null : t })}
          items={TABS.map((t) => ({ value: t, label: first ? `${TAB_LABEL[t]} · ${first.counts[t]}` : TAB_LABEL[t] }))}
        />
        <PillTabs
          aria-label="Severity"
          value={severity ?? 'all'}
          onChange={(s) => update({ severity: s === 'all' ? null : s })}
          items={[{ value: 'all' as const, label: 'All severities' }, ...INCIDENT_SEVERITIES.map((s) => ({ value: s, label: SEVERITY_SHORT[s] }))]}
        />
      </div>
      <Card className="overflow-hidden">
        <div className="relative overflow-x-auto">
          <DataTable
            label="Incidents"
            columns={columns}
            rows={rows}
            getRowId={(i) => i.id}
            rowLabel={(i) => `${i.reference} ${i.title}`}
            onRowClick={(i) => navigate(`/integration-health/incidents/${i.id}`)}
            state={state}
            className={!state ? 'md:min-w-[860px]' : undefined}
            footer={
              rows.length > 0 ? (
                <div className="flex items-center gap-2 border-t border-border-default px-4 py-3">
                  <p className="min-w-0 flex-1 text-caption text-text-secondary">
                    Showing {rows.length}
                    {total !== undefined ? ` of ${total}` : ''} · newest first · a row opens the incident
                  </p>
                  {list.hasNextPage && (
                    <Button variant="ghost" size="sm" loading={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
                      Load more <ChevronRight aria-hidden className="size-4" />
                    </Button>
                  )}
                </div>
              ) : undefined
            }
          />
        </div>
      </Card>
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
