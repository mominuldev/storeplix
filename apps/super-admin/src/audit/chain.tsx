import { isApiError } from '@storeplix/api-client';
import { AUDIT_CHAIN_BREAK_LABELS, type AuditChainBreak, type AuditChainBreakReason, type AuditChainSummary } from '@storeplix/types';
import { Badge, Button, ProgressBar, cn } from '@storeplix/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Shield, ShieldAlert, ShieldCheck } from 'lucide-react';
import { api } from '../lib/api';
import { errorMessage } from '../lib/errors';
import { useCan } from '../lib/permissions';
import { useToast } from '../lib/toast';
import { CHAIN_POLL_MS, CHAIN_STATUS_LABELS, auditChainKeys, chainTone, count, dayTime, securityKeys } from '../security/format';
import { actionLabel } from './actionLabel';

/**
 * `GET /admin/audit-logs/chain` (`view_system_health`). Polled every 5 s while a verification runs (§7, P9D-20) and
 * otherwise left alone; `initial` seeds it from the Security overview so both screens agree.
 */
export function useChainSummary(enabled = true) {
  return useQuery({
    queryKey: auditChainKeys.summary,
    queryFn: () => api.admin.auditChain.summary(),
    enabled,
    retry: false,
    refetchInterval: (q) => (q.state.data?.status === 'verifying' ? CHAIN_POLL_MS : false),
  });
}

/** "Verifying 63%" / "Chain intact" … (StatusPill 31:6633 in the chain tones). */
export function ChainPill({ summary }: { summary: AuditChainSummary }) {
  const label = summary.status === 'verifying' && summary.progress_percent !== null ? `Verifying ${Math.round(summary.progress_percent)}%` : CHAIN_STATUS_LABELS[summary.status];
  return (
    <Badge size="sm" dot tone={chainTone[summary.status]} data-testid="chain-pill">
      {label}
    </Badge>
  );
}

const BREAK_SENTENCES: Partial<Record<AuditChainBreakReason, string>> = {
  hash_mismatch: 'Its stored hash doesn’t match the hash recomputed from the entry',
  prev_mismatch: 'Its hash doesn’t match the entry before it',
  seq_gap: 'Entries are missing from the chain at this point',
};

/** The newest failed verification's first break (stored vs recomputed hashes, reason). */
function firstBreak(summary: AuditChainSummary | undefined): AuditChainBreak | null {
  return summary?.last_finished?.breaks[0] ?? null;
}

function progressText(s: AuditChainSummary): string {
  const pct = s.progress_percent !== null ? ` (${Math.round(s.progress_percent)}%)` : '';
  if (s.entries_checked === null) return `Verifying the chain…${pct} You can leave this page.`;
  const total = s.entries_total !== null ? ` of ${count(s.entries_total)}` : '';
  return `Verifying the chain… ${count(s.entries_checked)}${total} entries${pct}. You can leave this page.`;
}

function failedText(s: AuditChainSummary): string {
  const where = s.entries_checked !== null ? ` at entry ${count(s.entries_checked)}` : '';
  const why = s.failure_reason === 'timed_out' ? `timed out${where}` : s.failure_reason ? `${s.failure_reason.replace(/_/g, ' ')}${where}` : `stopped${where}`;
  return `Couldn’t finish the chain check (${why}). Nothing was changed — try again or check the queue.`;
}

// Audit chain banner (states 2169:13359 never verified · 2169:13365 verifying · 2169:13371 intact · 2169:13377 broken
// · 2169:13383 failed / timed out; broken as drawn in 2167:12680 with the pill and **Show entry** on the right).
export function ChainBanner({ summary, onShowEntry }: { summary: AuditChainSummary; onShowEntry?: (entryId: string) => void }) {
  const s = summary;
  if (s.status === 'broken') {
    const b = s.broken_at;
    const brk = firstBreak(s);
    const sentence = (brk && BREAK_SENTENCES[brk.reason]) ?? (brk ? AUDIT_CHAIN_BREAK_LABELS[brk.reason] : 'Its hash doesn’t match the entry before it');
    const which = b ? [b.occurred_at ? dayTime(b.occurred_at) : null, b.action ? actionLabel(b.action) : null].filter(Boolean).join(' · ') : '';
    return (
      <section
        role="alert"
        aria-label="Audit chain"
        data-state="broken"
        className="flex flex-col gap-3 rounded-card border border-danger bg-danger-bg px-4 py-3.5 sm:flex-row sm:items-center"
      >
        <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-md bg-surface-card text-brand-600">
          <ShieldAlert className="size-4" />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h2 className="text-body font-semibold text-text-primary">Chain broken at entry #{b ? count(b.sequence) : '—'}</h2>
          <p className="text-caption text-text-secondary">
            {sentence}
            {which ? ` (${which})` : ''}. Later entries are still shown but can’t be proven untouched. Super admins were emailed — follow the audit-chain
            runbook. Checked {dayTime(s.last_verified_at)}
            {s.entries_checked !== null ? ` · ${count(s.entries_checked)} entries` : ''}.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-3">
          <span className="text-caption font-medium text-danger">Chain broken</span>
          {b?.entry_id && onShowEntry && (
            <Button variant="secondary" size="sm" onClick={() => onShowEntry(b.entry_id!)}>
              Show entry
            </Button>
          )}
        </div>
      </section>
    );
  }

  const tone = {
    never_verified: 'bg-surface-subtle',
    verifying: 'bg-info-bg',
    intact: 'bg-success-bg',
    failed: 'bg-warning-bg',
  }[s.status];
  const Icon = s.status === 'intact' ? ShieldCheck : s.status === 'failed' ? AlertTriangle : Shield;
  const iconTone = s.status === 'intact' ? 'text-success' : s.status === 'failed' ? 'text-warning' : s.status === 'verifying' ? 'text-info' : 'text-text-muted';
  const text =
    s.status === 'never_verified'
      ? `Audit chain not verified yet · the first check runs ${s.next_scheduled_at ? dayTime(s.next_scheduled_at) : 'tonight at 03:00'}, or press Verify chain.`
      : s.status === 'verifying'
        ? progressText(s)
        : s.status === 'intact'
          ? `Kept 2 years · tamper-evident · Chain intact · verified ${dayTime(s.last_verified_at)}${
              s.entries_checked !== null ? ` · ${count(s.entries_checked)} entries` : ''
            }${s.next_scheduled_at ? ` · next check ${dayTime(s.next_scheduled_at)}` : ''}.`
          : failedText(s);

  return (
    <section
      role={s.status === 'failed' ? 'alert' : 'status'}
      aria-label="Audit chain"
      data-state={s.status}
      className={cn('flex flex-col gap-2 rounded-lg px-4 py-3', tone)}
    >
      <div className="flex items-center gap-2.5">
        <Icon aria-hidden className={cn('size-4 shrink-0', iconTone)} />
        <p className="min-w-0 flex-1 text-body text-text-primary">{text}</p>
        <span className="hidden sm:inline-flex">
          <ChainPill summary={s} />
        </span>
      </div>
      {s.status === 'verifying' && <ProgressBar value={(s.progress_percent ?? 0) / 100} label="Chain verification progress" className="bg-surface-card" />}
    </section>
  );
}

// "Verify chain" (2167:12469): `manage_incidents` only (hidden otherwise), disabled "Verifying…" while a run is queued or
// running; 202 → the summary flips to verifying and polls; 409 `verification_running` → refresh and say so.
export function VerifyChainButton({ summary }: { summary: AuditChainSummary | undefined }) {
  const can = useCan();
  const qc = useQueryClient();
  const toast = useToast();
  const start = useMutation({
    mutationFn: () => api.admin.auditChain.startVerification({ scope: 'full' }),
    onSuccess: (v) => {
      qc.setQueryData<AuditChainSummary>(auditChainKeys.summary, (old) =>
        old
          ? {
              ...old,
              status: 'verifying',
              current: v,
              entries_checked: v.rows_checked,
              entries_total: v.rows_total,
              progress_percent: v.progress_percent ?? 0,
            }
          : old,
      );
      void qc.invalidateQueries({ queryKey: auditChainKeys.summary });
      void qc.invalidateQueries({ queryKey: securityKeys.overview });
      toast('Chain verification queued. You can leave this page.');
    },
    onError: (e) => {
      if (isApiError(e) && e.code === 'verification_running') {
        toast('A chain check is already running. Showing its progress.');
        void qc.invalidateQueries({ queryKey: auditChainKeys.summary });
        return;
      }
      toast(errorMessage(e), 'danger');
    },
  });
  if (!can('manage_incidents')) return null;
  const running = summary?.status === 'verifying';
  return (
    <Button variant="ghost" loading={start.isPending} disabled={running || start.isPending || !summary} onClick={() => start.mutate()}>
      {running ? 'Verifying…' : 'Verify chain'}
    </Button>
  );
}
