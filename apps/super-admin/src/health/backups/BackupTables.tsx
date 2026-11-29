import {
  BACKUP_RUN_KINDS,
  BACKUP_RUN_KIND_LABELS,
  formatBackupBytes,
  type BackupRun,
  type BackupRunKind,
  type BackupRunStatus,
  type RestoreDrillSummary,
} from '@storeplix/types';
import { Badge, Button, Card, DataTable, Select, cn, type DataTableColumn } from '@storeplix/ui';
import { useInfiniteQuery } from '@tanstack/react-query';
import { ChevronRight, Search } from 'lucide-react';
import type { ReactNode } from 'react';
import { Empty, ErrorState, LoadingRows } from '../../components/States';
import { api } from '../../lib/api';
import { duration } from '../format';
import {
  BACKUP_POLL_MS,
  DRILL_RESULT_LABELS,
  RUN_STATUS_LABELS,
  backupKeys,
  dayTimeSeconds,
  drillDuration,
  drillResultTone,
  fullDayTime,
  runStarted,
  runStatusTone,
} from './format';
import { RunbookButton } from './RunbookButton';

const PER_PAGE = 25;
const RUN_STATUSES: BackupRunStatus[] = ['succeeded', 'failed'];

function SectionHeader({ title, subtitle, children }: { title: string; subtitle: string; children?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2">
      <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
        <h2 className="text-body-lg font-medium text-text-primary">{title}</h2>
        <span className="text-caption text-text-muted">{subtitle}</span>
      </div>
      {children}
    </div>
  );
}

function Footer({ text, hasMore, loading, onMore }: { text: string; hasMore: boolean; loading: boolean; onMore: () => void }) {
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

// Backup runs header 2158:12145 + table 2158:11571 (§7.2): KIND (+ label or description) · STARTED · DURATION · SIZE ·
// STATUS (Failed pill + short redacted error); kind / status filters (URL `kind`, `status`); cursor Load more.
export function BackupRunsSection({
  kind,
  status,
  onFilter,
}: {
  kind: BackupRunKind | undefined;
  status: BackupRunStatus | undefined;
  onFilter: (patch: { kind?: BackupRunKind | null; status?: BackupRunStatus | null }) => void;
}) {
  const filters = { kind, status, per_page: PER_PAGE };
  const list = useInfiniteQuery({
    queryKey: backupKeys.runs(filters),
    queryFn: ({ pageParam }) => api.admin.backups.runs({ ...filters, cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.meta.next_cursor ?? undefined,
    refetchInterval: BACKUP_POLL_MS,
  });
  const rows = list.data?.pages.flatMap((p) => p.data) ?? [];
  const total = list.data?.pages[0]?.meta.total;
  const filtered = !!kind || !!status;

  const columns: DataTableColumn<BackupRun>[] = [
    {
      key: 'kind',
      header: 'Kind',
      width: 300,
      mobileLabel: false,
      cell: (r) => (
        <span className="flex min-w-0 flex-col">
          <span className="truncate text-body font-medium text-text-primary">{BACKUP_RUN_KIND_LABELS[r.kind]}</span>
          <span className="truncate text-caption text-text-muted">{r.label ?? r.description ?? '—'}</span>
        </span>
      ),
    },
    {
      key: 'started',
      header: 'Started',
      width: 170,
      cell: (r) => <span className="text-body text-text-secondary">{runStarted(r.started_at)}</span>,
    },
    {
      key: 'duration',
      header: 'Duration',
      width: 110,
      cell: (r) => <span className="text-body text-text-primary tabular-nums">{duration(r.duration_seconds)}</span>,
    },
    {
      key: 'size',
      header: 'Size',
      width: 110,
      cell: (r) => <span className="text-body text-text-secondary tabular-nums">{formatBackupBytes(r.size_bytes)}</span>,
    },
    {
      key: 'status',
      header: 'Status',
      cell: (r) => (
        <span className="flex min-w-0 items-center gap-2">
          <Badge size="sm" tone={runStatusTone[r.status]}>
            {RUN_STATUS_LABELS[r.status]}
          </Badge>
          {r.status === 'failed' && r.error && <span className="min-w-0 text-caption break-words whitespace-normal text-text-muted">{r.error}</span>}
        </span>
      ),
    },
  ];

  const state = list.isError ? (
    <ErrorState error={list.error} onRetry={() => void list.refetch()} title="Couldn’t load backup runs" />
  ) : list.isPending ? (
    <LoadingRows label="Loading backup runs" />
  ) : rows.length === 0 ? (
    filtered ? (
      <Empty
        icon={<Search />}
        title="No runs match these filters"
        description="Try another kind or status."
        action={
          <Button variant="secondary" onClick={() => onFilter({ kind: null, status: null })}>
            Clear filters
          </Button>
        }
      />
    ) : (
      <Empty icon={<Search />} title="No backup runs yet" description="Runs appear here when the backup host reports them." />
    )
  ) : undefined;

  return (
    <section aria-label="Backup runs" className="flex flex-col gap-3">
      <SectionHeader title="Backup runs" subtitle="Full, differential, expire and archive-check jobs reported by the backup host · newest first">
        <div className="flex gap-2">
          <Select
            aria-label="Kind"
            className="h-9 text-caption"
            value={kind ?? ''}
            onChange={(e) =>
              onFilter({
                kind: (e.target.value || null) as BackupRunKind | null,
              })
            }
          >
            <option value="">All kinds</option>
            {BACKUP_RUN_KINDS.map((k) => (
              <option key={k} value={k}>
                {BACKUP_RUN_KIND_LABELS[k]}
              </option>
            ))}
          </Select>
          <Select
            aria-label="Status"
            className="h-9 text-caption"
            value={status ?? ''}
            onChange={(e) =>
              onFilter({
                status: (e.target.value || null) as BackupRunStatus | null,
              })
            }
          >
            <option value="">All statuses</option>
            {RUN_STATUSES.map((s) => (
              <option key={s} value={s}>
                {RUN_STATUS_LABELS[s]}
              </option>
            ))}
          </Select>
        </div>
      </SectionHeader>
      <Card className="overflow-hidden">
        <div className="relative overflow-x-auto">
          <DataTable
            label="Backup runs"
            columns={columns}
            rows={rows}
            getRowId={(r) => r.id}
            state={state}
            className={!state ? 'md:min-w-[860px]' : undefined}
          />
        </div>
        {rows.length > 0 && (
          <Footer
            text={`Showing ${rows.length}${total !== undefined ? ` of ${total}` : ''} · newest first · times in Asia/Dhaka`}
            hasMore={!!list.hasNextPage}
            loading={list.isFetchingNextPage}
            onMore={() => void list.fetchNextPage()}
          />
        )}
      </Card>
    </section>
  );
}

// Restore drills header 2158:12148 + table 2158:12014 (§7.3): STARTED (+ DRILL-n · host) · TARGET TIME · DURATION (amber
// when ≥ target) · CHECKS · RUN BY · RESULT (last). A row opens the drill drawer (`?drill=`); Load more.
export function RestoreDrillsSection({ runbookUrl, onOpen }: { runbookUrl: string; onOpen: (id: string) => void }) {
  const list = useInfiniteQuery({
    queryKey: backupKeys.drills,
    queryFn: ({ pageParam }) => api.admin.backups.drills({ per_page: PER_PAGE, cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.meta.next_cursor ?? undefined,
    refetchInterval: BACKUP_POLL_MS,
  });
  const rows = list.data?.pages.flatMap((p) => p.data) ?? [];
  const total = list.data?.pages[0]?.meta.total;
  const target = rows[0]?.target_seconds ?? 3600;

  const columns: DataTableColumn<RestoreDrillSummary>[] = [
    {
      key: 'started',
      header: 'Started',
      width: 250,
      mobileLabel: false,
      cell: (d) => (
        <span className="flex min-w-0 flex-col">
          <span className="truncate text-body font-medium text-text-primary">{fullDayTime(d.started_at)}</span>
          <span className="truncate text-caption text-text-muted">
            {d.reference}
            {d.host ? ` · scratch host ${d.host}` : ''}
          </span>
        </span>
      ),
    },
    {
      key: 'target',
      header: 'Target time',
      width: 190,
      cell: (d) => <span className="text-body text-text-secondary tabular-nums">{dayTimeSeconds(d.target_time)}</span>,
    },
    {
      key: 'duration',
      header: 'Duration',
      width: 130,
      cell: (d) => (
        <span
          data-over={d.durations.total_seconds >= d.target_seconds || undefined}
          className={cn('text-body tabular-nums', d.durations.total_seconds >= d.target_seconds ? 'text-warning' : 'text-text-secondary')}
        >
          {drillDuration(d.durations.total_seconds)}
        </span>
      ),
    },
    {
      key: 'checks',
      header: 'Checks',
      width: 100,
      cell: (d) => (
        <span className="text-body text-text-primary tabular-nums">
          {d.checks_passed}/{d.checks_total}
        </span>
      ),
    },
    {
      key: 'run_by',
      header: 'Run by',
      width: 170,
      cell: (d) => <span className="truncate text-body text-text-secondary">{d.run_by ?? '—'}</span>,
    },
    {
      key: 'result',
      header: 'Result',
      cell: (d) => (
        <Badge size="sm" tone={drillResultTone[d.result]}>
          {DRILL_RESULT_LABELS[d.result]}
        </Badge>
      ),
    },
  ];

  const state = list.isError ? (
    <ErrorState error={list.error} onRetry={() => void list.refetch()} title="Couldn’t load restore drills" />
  ) : list.isPending ? (
    <LoadingRows label="Loading restore drills" />
  ) : rows.length === 0 ? (
    // States 2157:12418.
    <Empty
      icon={<Search />}
      title="No restore drills yet"
      description="Run the first drill — docs/deployment/BACKUP-RESTORE.md. Its report shows up here."
      action={<RunbookButton url={runbookUrl} size="sm" />}
    />
  ) : undefined;

  return (
    <section aria-label="Restore drills" className="flex flex-col gap-3">
      <SectionHeader title="Restore drills" subtitle="Monthly drills on a scratch host, run from the runbook · a row opens the report" />
      <Card className="overflow-hidden">
        <div className="relative overflow-x-auto">
          <DataTable
            label="Restore drills"
            columns={columns}
            rows={rows}
            getRowId={(d) => d.id}
            rowLabel={(d) => `${d.reference} ${fullDayTime(d.started_at)}`}
            onRowClick={(d) => onOpen(d.id)}
            state={state}
            className={!state ? 'md:min-w-[960px]' : undefined}
          />
        </div>
        {rows.length > 0 && (
          <Footer
            text={`Showing ${rows.length}${total !== undefined ? ` of ${total}` : ''} · newest first · amber duration = over the ${drillDuration(
              target,
            )} target · a row opens the drill report`}
            hasMore={!!list.hasNextPage}
            loading={list.isFetchingNextPage}
            onMore={() => void list.fetchNextPage()}
          />
        )}
      </Card>
    </section>
  );
}
