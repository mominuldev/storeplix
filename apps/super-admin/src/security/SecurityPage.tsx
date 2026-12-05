import { CSP_APPS, FINDING_SEVERITIES, type CspApp, type DependencyAuditSummary, type DependencyEcosystemSummary, type SecurityOverview } from '@storeplix/types';
import { Badge, Button, Card, Skeleton } from '@storeplix/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, BarChart3, Check, Clock, Package, Search, Shield } from 'lucide-react';
import { useEffect, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { Empty } from '../components/States';
import { HealthBreadcrumb, StatCard } from '../health/components';
import { RunbookButton } from '../health/backups/RunbookButton';
import { ago, duration } from '../health/format';
import { api } from '../lib/api';
import { useCan } from '../lib/permissions';
import {
  CHAIN_STATUS_LABELS,
  CSP_MODE_LABELS,
  DEFAULT_SECURITY_RUNBOOK,
  FINDING_SEVERITY_LABELS,
  SECURITY_POLL_MS,
  auditChainKeys,
  count,
  dayTime,
  secondsSince,
  securityKeys,
  severityLine,
  shortDay,
} from './format';
import { FindingDrawer } from './FindingDrawer';
import { AdvisoriesSection, CspSection, FindingsSection } from './SecurityTables';

const RUNBOOK_LABEL = 'Read the security runbook';

/** Stale banner 2167:12344: no dependency report for 36 h (P9D-24). */
function StaleAuditBanner({ audit }: { audit: DependencyAuditSummary }) {
  const since = secondsSince(audit.last_run_at);
  return (
    <p role="alert" className="flex items-center gap-2.5 rounded-lg bg-warning-bg px-4 py-3 text-body text-text-primary">
      <AlertTriangle aria-hidden className="size-4 shrink-0 text-warning" />
      Dependency audit is stale — the last report arrived {since === null ? 'a while' : duration(since)} ago (expected nightly). Check the security-audit job in
      GitHub Actions.
    </p>
  );
}

const valueTone = { default: '', success: 'text-success', warning: 'text-warning', danger: 'text-danger' } as const;
const v = (text: string, tone: keyof typeof valueTone = 'default') => <span className={valueTone[tone]}>{text}</span>;

function openSeverityLine(open: SecurityOverview['pentest']['open_by_severity']): string {
  const parts = FINDING_SEVERITIES.filter((s) => open[s] > 0).map((s) => `${open[s]} ${FINDING_SEVERITY_LABELS[s].toLowerCase()}`);
  return parts.length ? `${parts.join(' · ')} open` : 'nothing open';
}

function cspModeValue(modes: Record<CspApp, string>): string {
  const values = new Set(CSP_APPS.map((a) => modes[a]));
  if (values.size === 1) return CSP_MODE_LABELS[modes.storefront as keyof typeof CSP_MODE_LABELS] ?? modes.storefront;
  return 'Mixed';
}

// Stat tiles 2167:11889 + 2167:11911 (3 + 3; 2-up then 1-up below lg, P9D-28).
function Tiles({ o }: { o: SecurityOverview }) {
  const dep = o.dependency_audit;
  const chain = o.audit_chain;
  const p = o.pentest;
  const chainValue =
    chain.status === 'intact'
      ? v('Intact', 'success')
      : chain.status === 'broken'
        ? v('Broken', 'danger')
        : chain.status === 'verifying'
          ? v(chain.progress_percent !== null ? `Verifying ${Math.round(chain.progress_percent)}%` : 'Verifying')
          : chain.status === 'failed'
            ? v('Check failed', 'warning')
            : v('Not verified');
  const chainHint = [
    chain.last_verified_at ? `Verified ${dayTime(chain.last_verified_at)}` : CHAIN_STATUS_LABELS[chain.status],
    chain.entries_checked !== null ? `${count(chain.entries_checked)} entries` : null,
    chain.next_scheduled_at ? `next ${dayTime(chain.next_scheduled_at)}` : null,
  ]
    .filter(Boolean)
    .join(' · ');
  const modes = o.csp.modes;
  return (
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
      <StatCard
        icon={<Clock />}
        tone={o.open_high.total > 0 ? 'danger' : 'brand'}
        label="Open high & critical"
        value={v(count(o.open_high.total), o.open_high.total > 0 ? 'danger' : 'default')}
        hint={`${o.open_high.pentest} pentest · ${o.open_high.dependency} dependency · goal: 0 before release`}
      />
      <StatCard
        icon={<Package />}
        tone={dep.stale ? 'warning' : dep.result === 'failed' ? 'danger' : 'brand'}
        label="Dependency audit"
        value={dep.configured ? v(ago(secondsSince(dep.last_run_at)), dep.stale ? 'warning' : 'default') : v('No report')}
        hint={dep.configured ? `${dayTime(dep.last_run_at)} · ${severityLine(dep.counts)}` : 'CI hasn’t sent an audit report yet'}
        hintTone={dep.stale ? 'warning' : 'muted'}
      />
      <StatCard
        icon={<BarChart3 />}
        label="CSP reports · 24 h"
        value={count(o.csp.reports_24h)}
        hint={`${o.csp.directives_24h} directive${o.csp.directives_24h === 1 ? '' : 's'} · ${o.csp.apps_24h} app${o.csp.apps_24h === 1 ? '' : 's'} · ${Math.round(
          o.csp.extension_share * 100,
        )}% from browser extensions`}
      />
      <StatCard
        icon={<BarChart3 />}
        label={p.label ?? 'Pentest'}
        value={p.total > 0 ? `${count(p.fixed)} / ${count(p.total)} fixed` : '—'}
        hint={p.total > 0 ? ['External vendor', openSeverityLine(p.open_by_severity), p.retest_on ? `retest ${shortDay(p.retest_on)}` : null].filter(Boolean).join(' · ') : 'No pentest findings imported yet'}
      />
      <StatCard
        icon={<Shield />}
        tone={chain.status === 'broken' ? 'danger' : chain.status === 'failed' ? 'warning' : 'brand'}
        label="Audit chain"
        value={chainValue}
        hint={chainHint}
        hintTone={chain.status === 'broken' ? 'danger' : 'muted'}
      />
      <StatCard
        icon={<Check />}
        tone={CSP_APPS.some((a) => modes[a] === 'off') ? 'warning' : 'brand'}
        label="CSP mode"
        value={cspModeValue(modes)}
        hint={CSP_APPS.map((a) => `${a} ${CSP_MODE_LABELS[modes[a]].toLowerCase()}`).join(' · ')}
      />
    </div>
  );
}

/** Notice 2167:11933 "Fix findings in code, not here". */
function Notice() {
  return (
    <div className="flex flex-col gap-1 rounded-[10px] bg-info-bg px-3.5 py-3 text-caption">
      <span className="font-medium text-info">Fix findings in code, not here</span>
      <span className="text-text-primary">
        This page only shows results. composer audit and pnpm audit run on every pull request and nightly on main; browsers send CSP reports to the API;
        pentest findings come from the vendor report. Only a finding’s status, owner and due date can change here, and every change writes audit_logs.
      </span>
    </div>
  );
}

function Row({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex gap-3 text-body">
      <dt className="w-[92px] shrink-0 text-text-secondary">{label}</dt>
      <dd className="min-w-0 flex-1 break-words text-text-primary">{value}</dd>
    </div>
  );
}

function Column({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <h3 className="text-caption font-medium text-text-muted uppercase">{title}</h3>
      <dl className="flex flex-col gap-2">{children}</dl>
    </div>
  );
}

const ECOSYSTEM_TITLES = { composer: 'API · composer', pnpm: 'JS workspace · pnpm' } as const;
const ECOSYSTEM_PACKAGES = { composer: 'composer.lock', pnpm: 'prod + dev' } as const;

function EcosystemColumn({ e, lastRunAt }: { e: DependencyEcosystemSummary; lastRunAt: string | null }) {
  return (
    <Column title={ECOSYSTEM_TITLES[e.key]}>
      <Row label="Last run" value={[dayTime(lastRunAt), e.duration_seconds !== null ? duration(e.duration_seconds) : null].filter(Boolean).join(' · ')} />
      <Row label="Packages" value={`${count(e.packages)} (${ECOSYSTEM_PACKAGES[e.key]})`} />
      <Row label="Advisories" value={severityLine(e.counts, false)} />
      <Row
        label="Result"
        value={
          <Badge size="sm" tone={e.result === 'passed' ? 'success' : 'danger'}>
            {e.result === 'passed' ? 'Passed' : 'Failed'}
          </Badge>
        }
      />
    </Column>
  );
}

const sevList = (list: string[]) => {
  const names = list.map((s) => s.charAt(0).toUpperCase() + s.slice(1));
  if (names.length <= 1) return names[0] ?? 'Nothing';
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)!.toLowerCase()}`;
};

// Dependency audit panel 2167:11936 (read-only): API · composer, JS workspace · pnpm, Policy (from
// `dependency_audit.policy`). Columns stack below lg.
function DependencyPanel({ audit, runbook }: { audit: DependencyAuditSummary; runbook: string }) {
  const pol = audit.policy;
  if (!audit.configured) {
    // No dependency audit yet 2167:12328.
    return (
      <Card aria-label="Dependency audit">
        <Empty
          icon={<Search />}
          title="No dependency audit yet"
          description="CI hasn’t sent an audit report. Check the security-audit job in GitHub Actions and its report token."
          action={<RunbookButton url={runbook} size="sm" label={RUNBOOK_LABEL} />}
        />
      </Card>
    );
  }
  const failOn = [...pol.fail_on_prod].sort((a, b) => (a === 'high' ? -1 : b === 'high' ? 1 : 0));
  return (
    <Card className="flex flex-col gap-4 p-5" aria-label="Dependency audit">
      <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
        <h2 className="text-body-lg font-medium text-text-primary">Dependency audit</h2>
        <span className="text-caption text-text-muted">Nightly on main and on every pull request · CI fails on {sevList(failOn).toLowerCase()}</span>
      </div>
      <div className="grid gap-6 md:grid-cols-2 xl:grid-cols-3 xl:gap-8">
        {audit.ecosystems.map((e) => (
          <EcosystemColumn key={e.key} e={e} lastRunAt={audit.last_run_at} />
        ))}
        <Column title="Policy">
          <Row label="CI fails on" value={`${sevList(failOn)} (production) · ${sevList(pol.fail_on_dev).toLowerCase()} (dev)`} />
          <Row
            label="Ignored"
            value={
              audit.ignored_count > 0
                ? `${audit.ignored_count} advisor${audit.ignored_count === 1 ? 'y' : 'ies'}${audit.next_ignore_expiry ? ` · expires ${shortDay(audit.next_ignore_expiry)}` : ''}`
                : 'None'
            }
          />
          <Row label="Ignore rule" value={`Needs a reason and an expiry · max ${pol.exception_max_days} days · ${pol.exceptions_file}`} />
          <Row label="Report" value={audit.commit_sha ? `Sent by CI after each run · ${audit.commit_sha.slice(0, 7)}` : 'Sent by CI after each run'} />
        </Column>
      </div>
    </Card>
  );
}

/** Loading 2167:12288. */
function SecuritySkeleton() {
  return (
    <div role="status" aria-label="Loading security status" className="flex flex-col gap-4">
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {Array.from({ length: 6 }, (_, i) => (
          <Skeleton key={i} className="h-32 w-full rounded-card" />
        ))}
      </div>
      <Skeleton className="h-16 w-full rounded-lg" />
      <Skeleton className="h-44 w-full rounded-card" />
      <Skeleton className="h-72 w-full rounded-card" />
    </div>
  );
}

// Platform / Security hardening `/security` 2167:11866 (PHASE-9D §7, `view_system_health`): breadcrumb, header + pill +
// Read the security runbook, stale banner, six tiles, notice, dependency panel, advisories, CSP groups, pentest findings
// (rows `manage_incidents` only; row → drawer `?finding=`). Polled every 60 s. Read-only apart from the finding drawer.
export function SecurityPage() {
  const can = useCan();
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const findingId = params.get('finding');
  const overview = useQuery({
    queryKey: securityKeys.overview,
    queryFn: () => api.admin.security.overview(),
    refetchInterval: SECURITY_POLL_MS,
  });
  const o = overview.data;
  const runbook = o?.runbook_path || DEFAULT_SECURITY_RUNBOOK;
  // Keep the audit-log banner's cache in step with the chain summary the overview carries.
  useEffect(() => {
    if (o) qc.setQueryData(auditChainKeys.summary, o.audit_chain);
  }, [o, qc]);
  const setFinding = (id: string | null) => {
    const next = new URLSearchParams(params);
    if (id) next.set('finding', id);
    else next.delete('finding');
    setParams(next, { replace: true });
  };

  return (
    <>
      <HealthBreadcrumb items={[{ label: 'Platform settings', to: can('manage_settings') ? '/settings' : undefined }, { label: 'Security hardening' }]} />
      <header className="flex flex-col gap-4 sm:flex-row sm:items-center">
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-heading-24 text-text-primary">Security hardening</h1>
            {o && (
              <Badge size="sm" tone={o.open_high.total > 0 ? 'warning' : 'success'} data-testid="high-pill">
                {o.open_high.total > 0 ? `${o.open_high.total} high open` : 'No high findings'}
              </Badge>
            )}
          </div>
          <p className="text-body text-text-secondary">
            Dependency audit, CSP violation reports and pentest findings · read-only except finding status · times in Asia/Dhaka
          </p>
        </div>
        {o && <RunbookButton url={runbook} label={RUNBOOK_LABEL} />}
      </header>

      {overview.isError && !o ? (
        // Load error 2167:12320.
        <Card>
          <div role="alert">
            <Empty
              icon={<AlertTriangle />}
              title="Couldn’t load security status"
              description="The API didn’t answer. Audits, reports and findings are unchanged — try again in a moment."
              action={<Button onClick={() => void overview.refetch()}>Try again</Button>}
            />
          </div>
        </Card>
      ) : !o ? (
        <SecuritySkeleton />
      ) : (
        <>
          {o.dependency_audit.configured && o.dependency_audit.stale && <StaleAuditBanner audit={o.dependency_audit} />}
          {overview.isError && (
            <p role="alert" className="rounded-lg bg-warning-bg px-4 py-3 text-body text-text-primary">
              Couldn’t refresh security status. Showing the last results.
            </p>
          )}
          <Tiles o={o} />
          <Notice />
          <DependencyPanel audit={o.dependency_audit} runbook={runbook} />
          <AdvisoriesSection />
          <CspSection />
          <FindingsSection overview={o} runbook={runbook} onOpen={(id) => setFinding(id)} />
        </>
      )}
      {findingId && can('manage_incidents') && <FindingDrawer findingId={findingId} onClose={() => setFinding(null)} />}
    </>
  );
}
