import {
  CSP_VIOLATION_CLASS_LABELS,
  FINDING_SEVERITIES,
  FINDING_STATUS_LABELS,
  type CspViolationGroup,
  type DependencyAdvisory,
  type SecurityFindingSummary,
  type SecurityOverview,
} from '@storeplix/types';
import { Badge, Button, Card, DataTable, cn, type DataTableColumn } from '@storeplix/ui';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { ChevronRight, Lock, Search } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Empty, ErrorState, LoadingRows } from '../components/States';
import { RunbookButton } from '../health/backups/RunbookButton';
import { ago } from '../health/format';
import { api } from '../lib/api';
import { useCan } from '../lib/permissions';
import {
  ADVISORY_SEVERITY_LABELS,
  CSP_APP_LABELS,
  FINDING_SEVERITY_LABELS,
  SECURITY_POLL_MS,
  advisoryTone,
  count,
  cspClassTone,
  daysSince,
  findingSeverityText,
  findingStatusTone,
  retestText,
  secondsSince,
  securityKeys,
  shortDay,
} from './format';

const PER_PAGE = 25;
const CSP_PAGE = 10;

function SectionHeader({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
      <h2 className="text-body-lg font-medium text-text-primary">{title}</h2>
      <span className="text-caption text-text-muted">{subtitle}</span>
    </div>
  );
}

function Footer({ text, hasMore, loading, onMore }: { text: string; hasMore: boolean; loading?: boolean; onMore: () => void }) {
  return (
    <div className="flex items-center gap-3 border-t border-border-default px-5 py-3.5">
      <p className="min-w-0 flex-1 text-caption text-text-secondary">{text}</p>
      {hasMore && (
        <Button variant="ghost" size="sm" loading={loading} onClick={onMore}>
          Load more <ChevronRight aria-hidden className="size-4" />
        </Button>
      )}
    </div>
  );
}

function TableCard({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section aria-label={label} className="flex flex-col gap-3">
      {children}
    </section>
  );
}

const twoLine = (main: ReactNode, sub: ReactNode) => (
  <span className="flex min-w-0 flex-col">
    <span className="truncate text-body font-medium text-text-primary">{main}</span>
    <span className="truncate text-caption text-text-muted">{sub}</span>
  </span>
);

/** "Open · PR #412 in review", "Open · 9 days", "Ignored until 31 Dec · dev only". */
function advisoryStatus(a: DependencyAdvisory): string {
  if (a.status === 'ignored') return `Ignored until ${shortDay(a.ignored_until)}${a.dev_only ? ' · dev only' : ''}`;
  if (a.linked_pr) return `Open · ${a.linked_pr}`;
  const d = daysSince(a.first_seen_at) ?? 0;
  return `Open · ${d} day${d === 1 ? '' : 's'}`;
}

// Open dependency advisories 2167:11983 + table 2167:11986: PACKAGE (+ apps · dev only) · ADVISORY · INSTALLED · FIXED IN
// · SEVERITY · STATUS; moderate and above, open first (API order), cursor Load more.
export function AdvisoriesSection() {
  const filters = { per_page: PER_PAGE };
  const list = useInfiniteQuery({
    queryKey: securityKeys.advisories(filters),
    queryFn: ({ pageParam }) => api.admin.security.advisories({ ...filters, cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.meta.next_cursor ?? undefined,
    refetchInterval: SECURITY_POLL_MS,
  });
  const rows = list.data?.pages.flatMap((p) => p.data) ?? [];
  const columns: DataTableColumn<DependencyAdvisory>[] = [
    {
      key: 'package',
      header: 'Package',
      width: 240,
      mobileLabel: false,
      cell: (a) => twoLine(a.package, [a.apps.join(', ') || a.ecosystem, a.dev_only ? 'dev only' : a.ecosystem].filter((x, i, all) => all.indexOf(x) === i).join(' · ')),
    },
    {
      key: 'advisory',
      header: 'Advisory',
      cell: (a) => (
        <span className="flex min-w-0 flex-col">
          <span className="text-body break-words whitespace-normal text-text-primary">{a.title}</span>
          <span className="truncate text-caption text-text-muted">{a.advisory_id}</span>
        </span>
      ),
    },
    { key: 'installed', header: 'Installed', width: 100, cell: (a) => <span className="text-body text-text-primary tabular-nums">{a.installed_version}</span> },
    { key: 'fixed', header: 'Fixed in', width: 100, cell: (a) => <span className="text-body text-text-secondary tabular-nums">{a.fixed_version ?? '—'}</span> },
    {
      key: 'severity',
      header: 'Severity · status',
      width: 280,
      cell: (a) => (
        <span className="flex min-w-0 items-center gap-2">
          <Badge size="sm" tone={advisoryTone[a.severity]}>
            {ADVISORY_SEVERITY_LABELS[a.severity]}
          </Badge>
          <span className="min-w-0 text-caption break-words whitespace-normal text-text-muted">{advisoryStatus(a)}</span>
        </span>
      ),
    },
  ];
  const state = list.isError ? (
    <ErrorState error={list.error} onRetry={() => void list.refetch()} title="Couldn’t load advisories" />
  ) : list.isPending ? (
    <LoadingRows label="Loading advisories" />
  ) : rows.length === 0 ? (
    // No open advisories 2169:13341.
    <Empty icon={<Search />} title="No open advisories" description="composer audit and pnpm audit found nothing at moderate or above in the last run." />
  ) : undefined;

  return (
    <TableCard label="Open dependency advisories">
      <SectionHeader title="Open dependency advisories" subtitle="Moderate and above first · fixed by upgrading in a pull request · the next audit closes them" />
      <Card className="overflow-hidden">
        <div className="relative overflow-x-auto">
          <DataTable label="Open dependency advisories" columns={columns} rows={rows} getRowId={(a) => a.id} state={state} className={!state ? 'md:min-w-[900px]' : undefined} />
        </div>
        {rows.length > 0 && (
          <Footer
            text={`Showing ${rows.length} · advisories come from composer audit and pnpm audit`}
            hasMore={!!list.hasNextPage}
            loading={list.isFetchingNextPage}
            onMore={() => void list.fetchNextPage()}
          />
        )}
      </Card>
    </TableCard>
  );
}

const originsLine = (g: CspViolationGroup) =>
  g.top_blocked_origins.length ? g.top_blocked_origins.map((o) => `${o.origin} ${count(o.count)}`).join(' · ') : '—';

// CSP violation reports · last 24 h 2169:13001 + table 2169:13004: DIRECTIVE · APP · REPORTS · PAGES · LAST SEEN · TOP
// BLOCKED ORIGINS (class pill + "origin n · origin n"). ≤ 100 groups from the API; shown 10 at a time.
export function CspSection() {
  const [shown, setShown] = useState(CSP_PAGE);
  const list = useQuery({
    queryKey: securityKeys.csp,
    queryFn: () => api.admin.security.cspViolations({ range: '24h' }),
    refetchInterval: SECURITY_POLL_MS,
  });
  const all = list.data ?? [];
  const rows = all.slice(0, shown);
  const total = all.reduce((n, g) => n + g.reports, 0);
  const columns: DataTableColumn<CspViolationGroup>[] = [
    {
      key: 'directive',
      header: 'Directive · app',
      width: 220,
      mobileLabel: false,
      cell: (g) => twoLine(g.directive, `${CSP_APP_LABELS[g.app]}${g.disposition === 'report' ? ' · report-only' : ''}`),
    },
    { key: 'reports', header: 'Reports · 24 h', width: 120, cell: (g) => <span className="text-body text-text-primary tabular-nums">{count(g.reports)}</span> },
    { key: 'pages', header: 'Pages', width: 80, cell: (g) => <span className="text-body text-text-primary tabular-nums">{count(g.pages)}</span> },
    { key: 'last', header: 'Last seen', width: 110, cell: (g) => <span className="text-body text-text-secondary">{ago(secondsSince(g.last_seen_at))}</span> },
    {
      key: 'origins',
      header: 'Top blocked origins',
      cell: (g) => (
        <span className="flex min-w-0 items-center gap-2">
          <Badge size="sm" tone={cspClassTone[g.classification]}>
            {CSP_VIOLATION_CLASS_LABELS[g.classification]}
          </Badge>
          <span className="min-w-0 text-caption break-all whitespace-normal text-text-muted">{originsLine(g)}</span>
        </span>
      ),
    },
  ];
  const state = list.isError ? (
    <ErrorState error={list.error} onRetry={() => void list.refetch()} title="Couldn’t load CSP reports" />
  ) : list.isPending ? (
    <LoadingRows label="Loading CSP reports" />
  ) : all.length === 0 ? (
    // No CSP reports in 24 h 2169:13329.
    <Empty icon={<Search />} title="No CSP reports in the last 24 h" description="Browsers didn’t block anything. Reports show up here within a minute of a violation." />
  ) : undefined;

  return (
    <TableCard label="CSP violation reports">
      <SectionHeader
        title="CSP violation reports · last 24 h"
        subtitle="Grouped by directive and app · only directive, blocked origin and page template are kept — no cookies, no user data"
      />
      <Card className="overflow-hidden">
        <div className="relative overflow-x-auto">
          <DataTable
            label="CSP violation reports"
            columns={columns}
            rows={rows}
            getRowId={(g) => `${g.directive}:${g.app}:${g.disposition}`}
            state={state}
            className={!state ? 'md:min-w-[900px]' : undefined}
          />
        </div>
        {all.length > 0 && (
          <Footer
            text={`${count(total)} reports in 24 h · ${all.length} group${all.length === 1 ? '' : 's'} · extension noise is shown but never alerts · reports are kept 30 days`}
            hasMore={all.length > shown}
            onMore={() => setShown((n) => n + CSP_PAGE)}
          />
        )}
      </Card>
    </TableCard>
  );
}

// Pentest findings 2167:12103 + table 2167:12106: FINDING (title + "PT-n · area") · OWNER · SEVERITY (coloured text) · DUE ·
// RETEST · STATUS; open first (API order); a row opens the drawer. Rows need `manage_incidents` (P9D-22); everyone else
// sees the counts from the overview and a Restricted note.
export function FindingsSection({ overview, runbook, onOpen }: { overview: SecurityOverview; runbook: string; onOpen: (id: string) => void }) {
  const can = useCan();
  const allowed = can('manage_incidents');
  const p = overview.pentest;
  const subtitle = `${p.label ? `External ${p.label.replace(/^Pentest/i, 'pentest')}` : 'External pentest'} · open first · a row opens the finding`;
  return (
    <TableCard label="Pentest findings">
      <SectionHeader title="Pentest findings" subtitle={allowed ? subtitle : 'External pentest · counts only'} />
      {allowed ? <FindingsTable runbook={runbook} onOpen={onOpen} /> : <RestrictedFindings overview={overview} />}
    </TableCard>
  );
}

function RestrictedFindings({ overview }: { overview: SecurityOverview }) {
  const p = overview.pentest;
  const open = FINDING_SEVERITIES.filter((s) => p.open_by_severity[s] > 0).map((s) => `${p.open_by_severity[s]} ${FINDING_SEVERITY_LABELS[s].toLowerCase()}`);
  return (
    <Card className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center" aria-label="Restricted">
      <span aria-hidden className="flex size-9 shrink-0 items-center justify-center rounded-md bg-surface-subtle text-text-muted">
        <Lock className="size-4" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-body font-semibold text-text-primary">Restricted</span>
        <span className="text-caption text-text-secondary">
          Finding details stay with staff who can manage incidents until they are fixed. {p.total > 0 ? `${p.fixed} of ${p.total} fixed` : 'No findings imported'}
          {open.length ? ` · open: ${open.join(' · ')}` : ''}.
        </span>
      </div>
    </Card>
  );
}

function FindingsTable({ runbook, onOpen }: { runbook: string; onOpen: (id: string) => void }) {
  const filters = { per_page: PER_PAGE };
  const list = useInfiniteQuery({
    queryKey: securityKeys.findingList(filters),
    queryFn: ({ pageParam }) => api.admin.security.findings.list({ ...filters, cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.meta.next_cursor ?? undefined,
    refetchInterval: SECURITY_POLL_MS,
  });
  const rows = list.data?.pages.flatMap((p) => p.data) ?? [];
  const columns: DataTableColumn<SecurityFindingSummary>[] = [
    { key: 'finding', header: 'Finding', mobileLabel: false, cell: (f) => twoLine(f.title, `${f.ref} · ${f.area}`) },
    { key: 'owner', header: 'Owner', width: 160, cell: (f) => <span className="truncate text-body text-text-secondary">{f.owner?.name ?? 'No owner'}</span> },
    {
      key: 'severity',
      header: 'Severity',
      width: 100,
      cell: (f) => <span className={cn('text-body', findingSeverityText[f.severity])}>{FINDING_SEVERITY_LABELS[f.severity]}</span>,
    },
    {
      key: 'due',
      header: 'Due',
      width: 100,
      cell: (f) => (
        <span data-overdue={f.overdue || undefined} className={cn('text-body tabular-nums', f.overdue ? 'font-medium text-danger' : 'text-text-primary')}>
          {shortDay(f.due_on)}
        </span>
      ),
    },
    {
      key: 'retest',
      header: 'Retest',
      width: 130,
      cell: (f) => {
        const r = retestText(f.retest);
        return <span className={cn('text-body', r.className)}>{r.text}</span>;
      },
    },
    {
      key: 'status',
      header: 'Status',
      width: 130,
      cell: (f) => (
        <Badge size="sm" tone={findingStatusTone[f.status]}>
          {FINDING_STATUS_LABELS[f.status]}
        </Badge>
      ),
    },
  ];
  const state = list.isError ? (
    <ErrorState error={list.error} onRetry={() => void list.refetch()} title="Couldn’t load pentest findings" />
  ) : list.isPending ? (
    <LoadingRows label="Loading pentest findings" />
  ) : rows.length === 0 ? (
    // No pentest findings 2167:12336.
    <Empty
      icon={<Search />}
      title="No pentest findings yet"
      description="Findings are added from the vendor report after each external pentest. Nothing to track until then."
      action={<RunbookButton url={runbook} size="sm" label="Read the security runbook" />}
    />
  ) : undefined;
  return (
    <Card className="overflow-hidden">
      <div className="relative overflow-x-auto">
        <DataTable
          label="Pentest findings"
          columns={columns}
          rows={rows}
          getRowId={(f) => f.id}
          rowLabel={(f) => `${f.ref} ${f.title}`}
          onRowClick={(f) => onOpen(f.id)}
          state={state}
          className={!state ? 'md:min-w-[900px]' : undefined}
        />
      </div>
      {rows.length > 0 && (
        <Footer
          text={`Showing ${rows.length} · open first · Fixed needs a passed retest · a row opens the finding`}
          hasMore={!!list.hasNextPage}
          loading={list.isFetchingNextPage}
          onMore={() => void list.fetchNextPage()}
        />
      )}
    </Card>
  );
}
