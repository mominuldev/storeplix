import { Badge, Button, Drawer, Skeleton, cn } from '@storeplix/ui';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, Check, Shield } from 'lucide-react';
import type { ReactNode } from 'react';
import { ErrorState } from '../../components/States';
import { api } from '../../lib/api';
import {
  DEFAULT_RUNBOOK,
  DRILL_RESULT_LABELS,
  backupKeys,
  drillDuration,
  drillResultTone,
  fullDateTime,
  fullDateTimeSeconds,
  fullDay,
  restoredFromKind,
} from './format';

function Fact({ label, value, className }: { label: string; value: ReactNode; className?: string }) {
  return (
    <div className="flex gap-3 text-body">
      <dt className="w-[140px] shrink-0 text-text-secondary">{label}</dt>
      <dd className={cn('min-w-0 flex-1 font-medium break-words text-text-primary', className)}>{value}</dd>
    </div>
  );
}

function Section({ label, title, children }: { label: string; title: string; children: ReactNode }) {
  return (
    <section aria-label={label} className="flex flex-col gap-2">
      <h3 className="text-caption font-medium text-text-muted uppercase">{title}</h3>
      {children}
    </section>
  );
}

// Restore drill drawer (Figma 2159:12259 passed / 2159:12908 failed; §7.4), deep-linked by `?drill=<id>`: header
// "Restore drill · {date}" + result pill, DRILL-n · run by · scratch host; Drill facts 2159:12594, Durations 2159:12661
// (total green under the target, amber at/over), Checks 2159:12614 (failed rows in danger with the reason), Notes
// 2159:12720 (plain text), report box 2159:12637; footer 2159:12651 "Drill report · DRILL-n" + Close. Read-only.
export function RestoreDrillDrawer({ drillId, onClose }: { drillId: string; onClose: () => void }) {
  const query = useQuery({
    queryKey: backupKeys.drill(drillId),
    queryFn: () => api.admin.backups.drill(drillId),
    retry: false,
  });
  const d = query.data;
  const failed = d ? d.checks.filter((c) => !c.passed).length : 0;
  const over = d ? d.durations.total_seconds >= d.target_seconds : false;
  const kind = d ? restoredFromKind(d.restored_from_label) : null;

  return (
    <Drawer
      open
      onClose={onClose}
      width={520}
      title={
        d ? (
          <span className="flex items-center gap-2.5">
            <span className="truncate">Restore drill · {fullDay(d.started_at)}</span>
            <Badge size="sm" dot tone={drillResultTone[d.result]}>
              {DRILL_RESULT_LABELS[d.result]}
            </Badge>
          </span>
        ) : (
          'Restore drill'
        )
      }
      description={d ? [d.reference, d.run_by ? `run by ${d.run_by}` : null, d.host ? `scratch host ${d.host}` : null].filter(Boolean).join(' · ') : undefined}
      footer={
        <>
          <span className="flex min-w-0 flex-1 items-center gap-1.5 text-caption text-text-muted">
            <Shield aria-hidden className="size-3.5 shrink-0" />
            <span className="truncate">Drill report{d ? ` · ${d.reference}` : ''}</span>
          </span>
          <Button variant="secondary" onClick={onClose}>
            Close
          </Button>
        </>
      }
    >
      {query.isPending ? (
        <div role="status" aria-label="Loading drill report" className="flex flex-col gap-3 px-7 py-5">
          <Skeleton className="h-4 w-1/3" />
          <Skeleton className="h-32 w-full rounded-lg" />
          <Skeleton className="h-24 w-full rounded-lg" />
          <Skeleton className="h-48 w-full rounded-lg" />
        </div>
      ) : query.isError ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} title="We couldn’t load this drill" />
      ) : (
        d && (
          <div className="flex flex-col gap-5 px-5 py-5 sm:px-7">
            <Section label="Drill" title="Drill">
              <dl className="flex flex-col gap-2">
                <Fact label="Target time" value={`${fullDateTimeSeconds(d.target_time)} (Asia/Dhaka)`} />
                <Fact label="Restored from" value={d.restored_from_label ? `${d.restored_from_label}${kind ? ` · ${kind}` : ''}` : '—'} />
                <Fact label="Started" value={fullDateTime(d.started_at)} />
                <Fact label="Finished" value={fullDateTime(d.finished_at)} />
                <Fact label="Run by" value={d.run_by ?? '—'} />
                <Fact label="Host" value={d.host ? `${d.host} · scratch, destroyed after the drill` : '—'} />
              </dl>
            </Section>

            <Section label="Durations" title="Durations">
              <dl className="flex flex-col gap-2">
                <Fact label="Restore" value={drillDuration(d.durations.restore_seconds)} />
                <Fact label="WAL replay" value={drillDuration(d.durations.wal_replay_seconds)} />
                <Fact label="Verification" value={drillDuration(d.durations.verify_seconds)} />
                <Fact
                  label="Total"
                  className={over ? 'text-warning' : 'text-success'}
                  value={`${drillDuration(d.durations.total_seconds)} · ${
                    over ? `over the ${drillDuration(d.target_seconds)} target` : `target under ${drillDuration(d.target_seconds)}`
                  }`}
                />
              </dl>
            </Section>

            <Section label="Checks" title={`Checks · ${d.checks_passed}/${d.checks_total} passed${failed ? ` · ${failed} failed` : ''}`}>
              <ul className="flex flex-col gap-2">
                {d.checks.map((c) => (
                  <li key={c.key} data-passed={c.passed} className={cn('flex items-center gap-2 text-body', c.passed ? 'text-text-primary' : 'text-danger')}>
                    {c.passed ? (
                      <Check aria-label="Passed" className="size-4 shrink-0 text-success" />
                    ) : (
                      <AlertTriangle aria-label="Failed" className="size-4 shrink-0 text-danger" />
                    )}
                    <span className="min-w-0 flex-1">
                      {c.label}
                      {c.detail ? ` · ${c.detail}` : ''}
                    </span>
                  </li>
                ))}
              </ul>
            </Section>

            {d.notes && (
              <Section label="Notes" title="Notes">
                {/* Plain text from the report (redacted by the API, S366) — never HTML. */}
                <p className="text-body font-medium whitespace-pre-line text-text-primary">{d.notes}</p>
              </Section>
            )}

            <div className="flex flex-col gap-1 rounded-[10px] bg-info-bg px-3.5 py-3 text-caption">
              <span className="font-medium text-info">Report from {d.report_source}</span>
              <span className="text-text-primary">
                Read-only. Received {fullDateTime(d.received_at)} from the backup host. Restores and drills never start from this page — see {DEFAULT_RUNBOOK}.
              </span>
            </div>
          </div>
        )
      )}
    </Drawer>
  );
}
