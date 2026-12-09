import type { AdminAuditFilters } from '@storeplix/api-client';
import type { AuditActorType, AuditChainBreak, AuditChainRowFilter } from '@storeplix/types';
import { Button, Card, Input, Select, Toggle } from '@storeplix/ui';
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { ScrollText, Search, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { ShopPickerDialog } from '../components/ShopPickerDialog';
import { Empty, ErrorState, LoadingRows } from '../components/States';
import { PageHeader } from '../layout/PageHeader';
import { api } from '../lib/api';
import { saveBlob } from '../lib/download';
import { errorMessage } from '../lib/errors';
import { useCan } from '../lib/permissions';
import { useToast } from '../lib/toast';
import { AuditTable } from './AuditTable';
import { ChainBanner, VerifyChainButton, useChainSummary } from './chain';
import { CursorFooter } from './CursorFooter';
import { useCursorPages } from './useCursorPages';

const ACTORS: { value: '' | AuditActorType; label: string }[] = [
  { value: '', label: 'All actors' },
  { value: 'platform_user', label: 'Platform staff' },
  { value: 'user', label: 'Merchant users' },
  { value: 'system', label: 'System' },
];

const ACTIONS = [
  { value: '', label: 'All actions' },
  { value: 'admin.', label: 'Staff sign-in & impersonation' },
  { value: 'tenant.', label: 'Suspensions' },
  { value: 'subscription.', label: 'Plan changes & extensions' },
  { value: 'billing.', label: 'Invoices & payments' },
  { value: 'domain.', label: 'Domains' },
  { value: 'platform.', label: 'Team & roles' },
  { value: 'security_finding.', label: 'Pentest findings' },
  { value: 'audit_', label: 'Audit chain & exports' },
];

// PHASE-9D §5.2 `filter[chain_status]`.
const CHAIN_FILTERS: { value: '' | AuditChainRowFilter; label: string }[] = [
  { value: '', label: 'Any chain state' },
  { value: 'sealed', label: 'Sealed' },
  { value: 'pending', label: 'Not sealed yet' },
  { value: 'legacy', label: 'Before the chain' },
  { value: 'broken', label: 'Broken' },
];
const CHAIN_VALUES = CHAIN_FILTERS.map((c) => c.value).filter(Boolean) as AuditChainRowFilter[];

const PER_PAGE = 50;

// Audit log 39:16118 (§7.1 + PHASE-9D §7, Q100 answered): Verify chain (`manage_incidents`) and Export CSV
// (`manage_settings`) in the header, the chain banner (2169:13359 – 2169:13383, polled while verifying), Actor / Action
// type / Merchant / Date / Chain filters + "Impersonations only", expandable rows with the before/after diff. Broken
// banner → **Show entry** expands and scrolls to the named row (switching to the Broken filter when it isn't on this page).
export function AuditLogPage() {
  const [params, setParams] = useSearchParams();
  const [picker, setPicker] = useState(false);
  const [focus, setFocus] = useState<{ id: string | null; n: number }>({ id: null, n: 0 });
  const can = useCan();
  const toast = useToast();
  const chain = useChainSummary(can('view_system_health'));
  const set = (k: string, v: string | null) => {
    const next = new URLSearchParams(params);
    if (v) next.set(k, v);
    else next.delete(k);
    if (k === 'tenant' && !v) next.delete('tenant_name');
    setParams(next, { replace: true });
  };

  const filters: AdminAuditFilters = {
    tenant: params.get('tenant') ?? undefined,
    actor_type: (params.get('actor_type') as AuditActorType | null) ?? undefined,
    action: params.get('action') ?? undefined,
    from: params.get('from') ?? undefined,
    to: params.get('to') ?? undefined,
    impersonation: params.get('impersonation') === '1',
    chain_status: CHAIN_VALUES.find((v) => v === params.get('chain_status')),
    per_page: PER_PAGE,
  };
  const pages = useCursorPages(JSON.stringify(filters));
  const query = { ...filters, cursor: pages.cursor };
  const list = useQuery({
    queryKey: ['admin', 'audit', query],
    queryFn: () => api.admin.auditLogs(query),
    placeholderData: keepPreviousData,
  });
  const filtered = !!(filters.tenant || filters.actor_type || filters.action || filters.from || filters.to || filters.impersonation || filters.chain_status);
  const rows = list.data?.data ?? [];

  const breaks = useMemo(() => {
    const out: Record<string, AuditChainBreak> = {};
    for (const b of chain.data?.last_finished?.breaks ?? []) if (b.entry_id) out[b.entry_id] = b;
    return out;
  }, [chain.data]);

  const showEntry = (id: string) => {
    setFocus((f) => ({ id, n: f.n + 1 }));
    if (!rows.some((r) => r.id === id) && filters.chain_status !== 'broken') set('chain_status', 'broken');
  };

  const exportCsv = useMutation({
    // The client drops cursor / per_page: the export takes the list filters only (≤ 50,000 rows, else 422).
    mutationFn: () => api.admin.auditChain.export(filters),
    onSuccess: (file) => {
      saveBlob(file.blob, file.filename);
      toast('Audit log exported. The export is recorded in the audit log.');
    },
    onError: (e) => toast(errorMessage(e), 'danger'),
  });

  return (
    <>
      <PageHeader
        title="Audit log"
        subtitle="Every admin and merchant action across Storeplix · times in Asia/Dhaka (GMT+6)"
        actions={
          (can('manage_incidents') || can('manage_settings')) && (
            <>
              <VerifyChainButton summary={chain.data} />
              {can('manage_settings') && (
                <Button variant="secondary" loading={exportCsv.isPending} onClick={() => exportCsv.mutate()}>
                  Export CSV
                </Button>
              )}
            </>
          )
        }
      />
      {chain.data && <ChainBanner summary={chain.data} onShowEntry={showEntry} />}
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-end gap-3 px-5 pt-5 pb-4">
          <Select label="Actor" value={filters.actor_type ?? ''} onChange={(e) => set('actor_type', e.target.value)} containerClassName="w-44">
            {ACTORS.map((a) => (
              <option key={a.value} value={a.value}>
                {a.label}
              </option>
            ))}
          </Select>
          <Select label="Action type" value={filters.action ?? ''} onChange={(e) => set('action', e.target.value)} containerClassName="w-56">
            {ACTIONS.map((a) => (
              <option key={a.value} value={a.value}>
                {a.label}
              </option>
            ))}
          </Select>
          <div className="flex flex-col gap-1.5">
            <span className="text-body font-medium text-text-primary">Merchant</span>
            {filters.tenant ? (
              <span className="flex h-11 items-center gap-2 rounded-md border border-border-default bg-surface-card pr-1.5 pl-3 text-body">
                <span className="max-w-40 truncate">{params.get('tenant_name') ?? 'Selected shop'}</span>
                <button
                  type="button"
                  aria-label="Clear merchant"
                  onClick={() => set('tenant', null)}
                  className="rounded-sm p-1 text-text-muted hover:bg-surface-subtle"
                >
                  <X aria-hidden className="size-4" />
                </button>
              </span>
            ) : (
              <Button variant="secondary" className="h-11" onClick={() => setPicker(true)}>
                <Search aria-hidden className="size-4" />
                Any merchant
              </Button>
            )}
          </div>
          <Input label="From" type="date" value={filters.from ?? ''} onChange={(e) => set('from', e.target.value)} containerClassName="w-40" />
          <Input label="To" type="date" value={filters.to ?? ''} onChange={(e) => set('to', e.target.value)} containerClassName="w-40" />
          <Select label="Chain" value={filters.chain_status ?? ''} onChange={(e) => set('chain_status', e.target.value)} containerClassName="w-44">
            {CHAIN_FILTERS.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </Select>
          <label className="flex h-11 items-center gap-2.5 rounded-md border border-border-default px-3 text-body text-text-primary">
            <Toggle label="Impersonations only" checked={!!filters.impersonation} onChange={(on) => set('impersonation', on ? '1' : null)} />
            Impersonations only
          </label>
          {filtered && (
            <Button variant="ghost" size="sm" className="h-11" onClick={() => setParams(new URLSearchParams(), { replace: true })}>
              Clear filters
            </Button>
          )}
        </div>
        <AuditTable
          rows={rows}
          focusId={focus.id}
          focusNonce={focus.n}
          breaks={breaks}
          state={
            list.isPending ? (
              <LoadingRows label="Loading audit log" />
            ) : list.isError ? (
              <ErrorState error={list.error} onRetry={() => void list.refetch()} />
            ) : list.data.data.length === 0 ? (
              <Empty
                icon={<ScrollText />}
                title={filtered ? 'No events match these filters' : 'No events yet'}
                description={filtered ? 'Try a wider date range or fewer filters.' : 'Admin and merchant actions are recorded here.'}
              />
            ) : undefined
          }
          footer={
            list.data && (list.data.data.length > 0 || pages.page > 1) ? (
              <CursorFooter
                page={pages.page}
                count={list.data.data.length}
                hasNext={!!list.data.meta.next_cursor}
                onPrev={pages.prev}
                onNext={() => list.data.meta.next_cursor && pages.next(list.data.meta.next_cursor)}
              />
            ) : undefined
          }
        />
      </Card>
      {picker && (
        <ShopPickerDialog
          title="Filter by merchant"
          onClose={() => setPicker(false)}
          onPick={(t) => {
            setPicker(false);
            const next = new URLSearchParams(params);
            next.set('tenant', t.id);
            next.set('tenant_name', t.name);
            setParams(next, { replace: true });
          }}
        />
      )}
    </>
  );
}
