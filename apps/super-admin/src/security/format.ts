import {
  FINDING_SLA_DAYS,
  type AdvisorySeverity,
  type AuditChainOverallStatus,
  type CspApp,
  type CspMode,
  type CspViolationClass,
  type DependencyAdvisoryFilters,
  type FindingRetest,
  type FindingSeverity,
  type FindingStatus,
  type SecurityFindingFilters,
  type SeverityCounts,
} from '@storeplix/types';
import type { BadgeTone } from '@storeplix/ui';

// PHASE-9D §7 display helpers (Figma 2167:11866 / 2167:12189 / audit chain 2169:13359 – 2169:13383). Times in Asia/Dhaka.
const TZ = 'Asia/Dhaka';
const dm = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: 'numeric', month: 'short' });
const dmy = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: 'numeric', month: 'short', year: 'numeric' });
const hm = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false });
const dayKey = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });

const parse = (iso: string | null | undefined): Date | null => {
  if (!iso) return null;
  // Plain dates (`2026-12-15`) are calendar days: read them at Dhaka noon so no zone moves them a day.
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(iso) ? `${iso}T06:00:00Z` : iso);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** "15 Dec" */
export const shortDay = (iso: string | null | undefined) => {
  const d = parse(iso);
  return d ? dm.format(d) : '—';
};
/** "15 Dec 2026" */
export const longDay = (iso: string | null | undefined) => {
  const d = parse(iso);
  return d ? dmy.format(d) : '—';
};
/** "Today 03:00", "Yesterday 22:15", "19 Nov 03:00". */
export function dayTime(iso: string | null | undefined, now = new Date()): string {
  const d = parse(iso);
  if (!d) return '—';
  const k = dayKey.format(d);
  const prefix = k === dayKey.format(now) ? 'Today' : k === dayKey.format(new Date(now.getTime() - 86_400_000)) ? 'Yesterday' : dm.format(d);
  return `${prefix} ${hm.format(d)}`;
}

/** Seconds since `iso` (≥ 0); null when unknown. */
export function secondsSince(iso: string | null | undefined, now = Date.now()): number | null {
  const d = parse(iso);
  return d ? Math.max(0, Math.round((now - d.getTime()) / 1000)) : null;
}

/** Whole days since `iso` (≥ 0). */
export function daysSince(iso: string | null | undefined, now = Date.now()): number | null {
  const s = secondsSince(iso, now);
  return s === null ? null : Math.floor(s / 86_400);
}

/** Today's calendar date in Dhaka (`YYYY-MM-DD`). */
export function todayInDhaka(now = new Date()): string {
  return dayKey.format(now);
}

/** `YYYY-MM-DD` + n days (calendar arithmetic, zone-free). */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return t.toISOString().slice(0, 10);
}

/** P9D-14: default due date = found date + the SLA for the severity (types `FINDING_SLA_DAYS`); null for Info. */
export function slaDueDate(foundOn: string, severity: FindingSeverity): string | null {
  const days = FINDING_SLA_DAYS[severity];
  return days === null ? null : addDays(foundOn.slice(0, 10), days);
}

/** "Critical: 3 days from the report · High: 7 · Medium: 30 · Low: 90 · Info: none" (from the SLA table). */
export function slaHint(): string {
  const parts = (Object.keys(FINDING_SLA_DAYS) as FindingSeverity[]).map((s, i) => {
    const days = FINDING_SLA_DAYS[s];
    const label = FINDING_SEVERITY_LABELS[s];
    if (days === null) return `${label}: none`;
    return i === 0 ? `${label}: ${days} days from the report` : `${label}: ${days}`;
  });
  return parts.join(' · ');
}

// Figma writes large counts with western grouping ("1,284,553").
export const count = (n: number) => n.toLocaleString('en-US');

export const ADVISORY_SEVERITY_LABELS: Record<AdvisorySeverity, string> = { critical: 'Critical', high: 'High', moderate: 'Moderate', low: 'Low' };
export const advisoryTone: Record<AdvisorySeverity, BadgeTone> = { critical: 'danger', high: 'danger', moderate: 'warning', low: 'neutral' };

/** "0 critical · 0 high · 3 moderate · 7 low" (`withCritical` false drops a zero critical, as the panel draws it). */
export function severityLine(counts: SeverityCounts, withCritical = true): string {
  const parts: string[] = [];
  if (withCritical || counts.critical > 0) parts.push(`${counts.critical} critical`);
  parts.push(`${counts.high} high`, `${counts.moderate} moderate`, `${counts.low} low`);
  return parts.join(' · ');
}

export const FINDING_SEVERITY_LABELS: Record<FindingSeverity, string> = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low', info: 'Info' };
/** Severity as coloured text in the findings table (2167:12106). */
export const findingSeverityText: Record<FindingSeverity, string> = {
  critical: 'text-danger font-semibold',
  high: 'text-danger',
  medium: 'text-text-primary',
  low: 'text-text-muted',
  info: 'text-text-muted',
};
export const findingSeverityTone: Record<FindingSeverity, BadgeTone> = { critical: 'danger', high: 'danger', medium: 'warning', low: 'neutral', info: 'neutral' };
export const findingStatusTone: Record<FindingStatus, BadgeTone> = { open: 'info', fixing: 'warning', fixed: 'success', accepted_risk: 'neutral' };
export const FINDING_STATUS_HINTS: Record<FindingStatus, string> = {
  open: 'Not started',
  fixing: 'Fix in progress',
  fixed: 'Needs a passed retest',
  accepted_risk: 'Needs a reason and an expiry',
};

/** RETEST column: Pending / — / Passed 28 Nov / Failed 28 Nov. */
export function retestText(r: FindingRetest): { text: string; className: string } {
  switch (r.status) {
    case 'pending':
      return { text: 'Pending', className: 'text-text-primary' };
    case 'passed':
      return { text: r.at ? `Passed ${shortDay(r.at)}` : 'Passed', className: 'text-success' };
    case 'failed':
      return { text: r.at ? `Failed ${shortDay(r.at)}` : 'Failed', className: 'text-danger' };
    default:
      return { text: '—', className: 'text-text-muted' };
  }
}

export const CSP_APP_LABELS: Record<CspApp, string> = { storefront: 'storefront', merchant: 'merchant dashboard', admin: 'super admin' };
export const CSP_MODE_LABELS: Record<CspMode, string> = { enforce: 'Enforced', 'report-only': 'Report-only', off: 'Off' };
export const cspClassTone: Record<CspViolationClass, BadgeTone> = { extension: 'neutral', content: 'neutral', review: 'warning', investigate: 'danger' };

export const CHAIN_STATUS_LABELS: Record<AuditChainOverallStatus, string> = {
  never_verified: 'Not verified',
  verifying: 'Verifying',
  intact: 'Chain intact',
  broken: 'Chain broken',
  failed: 'Check failed',
};
export const chainTone: Record<AuditChainOverallStatus, BadgeTone> = {
  never_verified: 'neutral',
  verifying: 'info',
  intact: 'success',
  broken: 'danger',
  failed: 'warning',
};

/** "9f3c…a71e" */
export function shortHash(hash: string | null | undefined): string {
  if (!hash) return '—';
  return hash.length > 12 ? `${hash.slice(0, 4)}…${hash.slice(-4)}` : hash;
}

export const securityKeys = {
  all: ['admin', 'security'] as const,
  overview: ['admin', 'security', 'overview'] as const,
  advisories: (f: DependencyAdvisoryFilters) => ['admin', 'security', 'advisories', f] as const,
  csp: ['admin', 'security', 'csp'] as const,
  findings: ['admin', 'security', 'findings'] as const,
  findingList: (f: SecurityFindingFilters) => ['admin', 'security', 'findings', 'list', f] as const,
  finding: (id: string) => ['admin', 'security', 'findings', 'detail', id] as const,
  owners: ['admin', 'observability', 'incidents', 'owners'] as const,
};
export const auditChainKeys = {
  summary: ['admin', 'audit-chain', 'summary'] as const,
};

export const SECURITY_POLL_MS = 60_000;
export const CHAIN_POLL_MS = 5_000;
export const DEFAULT_SECURITY_RUNBOOK = 'docs/deployment/SECURITY-INCIDENT.md';
