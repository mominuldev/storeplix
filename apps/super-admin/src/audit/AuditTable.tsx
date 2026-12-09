import { AUDIT_CHAIN_BREAK_LABELS, type AdminAuditEntry, type AuditChainBreak, type AuditChainRowStatus } from '@storeplix/types';
import { Avatar, Badge, Button, cn, copyText } from '@storeplix/ui';
import { ChevronDown, ChevronRight, Eye, ShieldAlert } from 'lucide-react';
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { formatDate, formatTime } from '../lib/format';
import { shortHash } from '../security/format';
import { actionLabel } from './actionLabel';
import { AuditDiff } from './AuditDiff';

export { actionLabel };

export const isImpersonationEntry = (e: AdminAuditEntry) => !!e.impersonation_id || e.action.startsWith('admin.impersonation');

function actorName(e: AdminAuditEntry): { name: string; sub: string } {
  if (e.actor.type === 'system') return { name: 'System', sub: 'Automation' };
  if (e.actor.type === 'platform_user')
    return {
      name: e.actor.name ?? 'Staff',
      sub: e.actor.email ?? 'Platform staff',
    };
  return {
    name: e.actor.name ?? 'Merchant user',
    sub: e.actor.email ?? 'Merchant',
  };
}

// Audit log 39:16118 (§7.1, PHASE-9D §7): Time · Actor · Action · Target · IP · Reason · chevron. Impersonation rows are
// amber (warning-bg); the row named by the newest failed verification is tinted danger (2167:12863). The expanded row
// (AuditLogRow 43:3961) shows Event ID, Request ID, user agent, IP, "Entry hash ← prev" and the Before / After diff from
// `changes[]` with Copy JSON (raw `meta` only when there is no diff). Session is not stored, so it is never shown.
// `focusId` (Show entry) expands that row and scrolls it into view once it is in `rows`. `showTenant={false}` inside a
// merchant's tab (same component, so the tenant view gets the same expanded row).
export function AuditTable({
  rows,
  state,
  footer,
  showTenant = true,
  focusId = null,
  focusNonce = 0,
  breaks,
}: {
  rows: AdminAuditEntry[];
  state?: ReactNode;
  footer?: ReactNode;
  showTenant?: boolean;
  focusId?: string | null;
  /** Bumped on every Show entry press so the same row opens again after it was collapsed. */
  focusNonce?: number;
  /** Breaks of the newest failed verification by entry id (stored vs recomputed hash in the expanded row). */
  breaks?: Record<string, AuditChainBreak>;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const rowRefs = useRef(new Map<string, HTMLTableRowElement>());
  const [shownFocus, setShownFocus] = useState<string | null>(null);
  const present = !!focusId && rows.some((r) => r.id === focusId);
  // Adjust state while rendering (not in an effect): open the focused row the first time it is in the page.
  const focusKey = `${focusId}:${focusNonce}`;
  if (present && focusKey !== shownFocus) {
    setShownFocus(focusKey);
    setOpen(focusId);
  }
  useEffect(() => {
    if (!focusId || !present) return;
    rowRefs.current.get(focusId)?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    rowRefs.current.get(focusId)?.focus?.();
  }, [focusId, focusNonce, present]);
  return (
    <div className="relative overflow-x-auto">
      <table className="w-full min-w-[860px] border-collapse text-left">
        <caption className="sr-only">Audit log</caption>
        <thead>
          <tr className="border-b border-border-default bg-surface-subtle text-caption font-medium tracking-[0.02em] text-text-muted uppercase">
            <th scope="col" className="w-[120px] px-4 py-2.5 font-medium">
              Time
            </th>
            <th scope="col" className="w-[190px] px-3 py-2.5 font-medium">
              Actor
            </th>
            <th scope="col" className="px-3 py-2.5 font-medium">
              Action
            </th>
            {showTenant && (
              <th scope="col" className="w-[170px] px-3 py-2.5 font-medium">
                Target
              </th>
            )}
            <th scope="col" className="w-[120px] px-3 py-2.5 font-medium">
              IP
            </th>
            <th scope="col" className="w-[220px] px-3 py-2.5 font-medium">
              Reason
            </th>
            <th scope="col" className="w-10 px-3 py-2.5">
              <span className="sr-only">Details</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {state ? (
            <tr>
              <td colSpan={showTenant ? 7 : 6}>{state}</td>
            </tr>
          ) : (
            rows.map((e) => {
              const expanded = open === e.id;
              const imp = isImpersonationEntry(e);
              const actor = actorName(e);
              const broken = e.chain?.status === 'broken';
              return (
                <Fragment key={e.id}>
                  <tr
                    ref={(el) => {
                      if (el) rowRefs.current.set(e.id, el);
                      else rowRefs.current.delete(e.id);
                    }}
                    tabIndex={focusId === e.id ? -1 : undefined}
                    data-chain={e.chain?.status}
                    className={cn(
                      'border-b border-border-default align-top outline-none',
                      broken ? 'bg-danger-bg/60' : imp ? 'bg-warning-bg/60' : expanded && 'bg-brand-50/60',
                    )}
                  >
                    <td className="px-4 py-3">
                      <span className="block text-body whitespace-nowrap text-text-primary">{formatDate(e.created_at)}</span>
                      <span className="block text-caption text-text-muted tabular-nums">{formatTime(e.created_at)}</span>
                    </td>
                    <td className="px-3 py-3">
                      <span className="flex min-w-0 items-center gap-2.5">
                        <Avatar name={actor.name} size="sm" />
                        <span className="flex min-w-0 flex-col">
                          <span className="truncate text-body font-medium text-text-primary">{actor.name}</span>
                          <span className="truncate text-caption text-text-muted">{actor.sub}</span>
                        </span>
                      </span>
                    </td>
                    <td className="px-3 py-3">
                      <span className="block text-body font-medium text-text-primary">{actionLabel(e.action)}</span>
                      <span className="flex flex-wrap items-center gap-1.5 text-caption text-text-muted">
                        {broken && (
                          <span className="inline-flex items-center gap-1 font-medium text-danger">
                            <ShieldAlert aria-hidden className="size-3" /> Chain broken
                          </span>
                        )}
                        {imp && (
                          <span className="inline-flex items-center gap-1 font-medium text-warning">
                            <Eye aria-hidden className="size-3" /> Impersonation
                          </span>
                        )}
                        <code className="font-sans">{e.action}</code>
                      </span>
                    </td>
                    {showTenant && (
                      <td className="px-3 py-3">
                        {e.tenant ? (
                          <Link to={`/merchants/${e.tenant.id}`} className="flex min-w-0 flex-col hover:underline">
                            <span className="truncate text-body text-text-primary">{e.tenant.name}</span>
                            <span className="truncate text-caption text-text-muted">{e.tenant.slug}</span>
                          </Link>
                        ) : (
                          <span className="text-caption text-text-muted">Platform</span>
                        )}
                      </td>
                    )}
                    <td className="px-3 py-3 text-body text-text-secondary tabular-nums">{e.ip ?? '—'}</td>
                    <td className="px-3 py-3 text-body text-text-secondary">
                      <span className="line-clamp-2">{e.reason ?? '—'}</span>
                    </td>
                    <td className="px-2 py-3">
                      <button
                        type="button"
                        aria-expanded={expanded}
                        aria-label={expanded ? 'Hide details' : 'Show details'}
                        onClick={() => setOpen(expanded ? null : e.id)}
                        className="rounded-md p-1 text-text-muted outline-none hover:bg-surface-subtle focus-visible:shadow-focus"
                      >
                        {expanded ? <ChevronDown aria-hidden className="size-4 text-brand-600" /> : <ChevronRight aria-hidden className="size-4" />}
                      </button>
                    </td>
                  </tr>
                  {expanded && (
                    <tr className="border-b border-border-default bg-surface-card">
                      <td colSpan={showTenant ? 7 : 6} className="px-4 py-4">
                        <AuditDetails entry={e} brk={breaks?.[e.id]} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })
          )}
        </tbody>
      </table>
      {footer}
    </div>
  );
}

const CHAIN_ROW_LABELS: Record<AuditChainRowStatus, string> = {
  sealed: 'Sealed',
  pending: 'Not sealed yet · sealed within 2 minutes',
  legacy: 'Before the hash chain (not chained)',
  broken: 'Chain broken here',
};

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-caption text-text-muted">{label}</dt>
      <dd className="text-body break-all text-text-primary">{children}</dd>
    </div>
  );
}

function AuditDetails({ entry, brk }: { entry: AdminAuditEntry; brk?: AuditChainBreak }) {
  const [copied, setCopied] = useState(false);
  const changes = entry.changes ?? [];
  const chain = entry.chain;
  const facts: [string, string | null][] = [
    ['Event ID', entry.id],
    ['Request ID', entry.request_id ?? null],
    ['IP', entry.ip],
    ['User agent', entry.user_agent],
    ['Reason', entry.reason],
    ['Subject', entry.subject ? `${entry.subject.type} · ${entry.subject.id}` : null],
    ['Impersonation', entry.impersonation_id],
  ];
  const copy = (
    <Button
      variant="ghost"
      size="sm"
      onClick={async () => {
        if (await copyText(JSON.stringify({ ...entry }, null, 2))) {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }
      }}
    >
      {copied ? 'Copied' : 'Copy JSON'}
    </Button>
  );
  return (
    <div className="grid gap-5 md:grid-cols-[260px_minmax(0,1fr)]">
      <dl className="flex flex-col gap-3">
        {facts
          .filter(([, v]) => v)
          .map(([k, v]) => (
            <Fact key={k} label={k}>
              {v}
            </Fact>
          ))}
        {chain && (
          <Fact label="Entry hash">
            {chain.hash ? (
              <span className="font-mono" title={`${chain.hash} ← ${chain.prev_hash ?? ''}`}>
                {shortHash(chain.hash)} ← prev {shortHash(chain.prev_hash)}
              </span>
            ) : (
              <span className="text-text-secondary">{CHAIN_ROW_LABELS[chain.status]}</span>
            )}
            {chain.hash && chain.seq !== null && (
              <span className="block text-caption text-text-muted">
                #{chain.seq.toLocaleString('en-US')} · {chain.chain_key === 'platform' ? 'platform chain' : 'shop chain'} · {CHAIN_ROW_LABELS[chain.status]}
              </span>
            )}
          </Fact>
        )}
      </dl>
      <div className="flex min-w-0 flex-col gap-3">
        {brk && (
          <section aria-label="Chain break" className="flex flex-col gap-2 rounded-lg border border-danger bg-danger-bg px-3.5 py-3">
            <div className="flex items-center gap-2">
              <Badge size="sm" tone="danger">
                {AUDIT_CHAIN_BREAK_LABELS[brk.reason]}
              </Badge>
              <span className="text-caption text-text-secondary">This entry no longer matches its recorded hash.</span>
            </div>
            <dl className="grid gap-1 text-caption sm:grid-cols-[110px_minmax(0,1fr)]">
              <dt className="text-text-muted">Stored</dt>
              <dd className="font-mono break-all text-text-primary">{brk.stored_hash ?? '—'}</dd>
              <dt className="text-text-muted">Recomputed</dt>
              <dd className="font-mono break-all text-text-primary">{brk.recomputed_hash ?? '—'}</dd>
              <dt className="text-text-muted">Previous</dt>
              <dd className="font-mono break-all text-text-primary">{brk.prev_hash ?? '—'}</dd>
            </dl>
          </section>
        )}
        {changes.length > 0 ? (
          <div className="flex min-w-0 flex-col gap-2">
            <div className="flex justify-end">{copy}</div>
            <AuditDiff changes={changes} subject={entry.subject?.type ?? null} />
          </div>
        ) : (
          <div className="flex min-w-0 flex-col gap-2">
            <div className="flex items-center justify-between gap-3">
              <span className="text-body font-semibold text-text-primary">Details (meta)</span>
              {copy}
            </div>
            <pre className="max-h-72 overflow-auto rounded-lg border border-border-default bg-surface-subtle p-3 text-caption leading-5 text-text-primary">
              {JSON.stringify(entry.meta ?? {}, null, 2)}
            </pre>
          </div>
        )}
      </div>
    </div>
  );
}
