import { isApiError } from '@storeplix/api-client';
import {
  HEALTH_COMPONENTS,
  QUEUE_NAMES,
  type AlertRule,
  type HealthComponentGroup,
  type HealthComponentStatus,
  type HealthMetric,
  type HealthRange,
  type HealthSummary,
  type IncidentCause,
  type IncidentOpenStatus,
  type IncidentSeverity,
  type IncidentStatus,
  type MonitoredComponentKey,
  type QueueState,
} from '@storeplix/types';
import type { BadgeTone } from '@storeplix/ui';

// PHASE-9A §9 display helpers. Times are shown in Asia/Dhaka (contract conventions).
const TZ = 'Asia/Dhaka';

export const HEALTH_STATUS_LABELS: Record<HealthComponentStatus, string> = {
  operational: 'Operational',
  degraded: 'Degraded',
  down: 'Down',
  unknown: 'No data',
};
export const healthStatusTone: Record<HealthComponentStatus, BadgeTone> = {
  operational: 'success',
  degraded: 'warning',
  down: 'danger',
  unknown: 'neutral',
};
/** Sidebar / dashboard dot (Figma 2154:11498): success · warning · danger · muted. */
export const healthDot: Record<HealthComponentStatus, string> = {
  operational: 'bg-success',
  degraded: 'bg-warning',
  down: 'bg-danger',
  unknown: 'bg-text-muted',
};

/** Tone of `healthStatusLine()` (same rules): unknown when stale, then down > degraded > all normal. */
export function statusLineTone(summary: Pick<HealthSummary, 'overall_status' | 'counts' | 'stale'> | null | undefined): HealthComponentStatus {
  if (!summary || summary.stale || summary.overall_status === 'unknown') return 'unknown';
  if (summary.counts.down > 0) return 'down';
  if (summary.counts.degraded > 0) return 'degraded';
  return 'operational';
}

export const RANGE_LABELS: Record<HealthRange, string> = { '24h': 'Last 24 h', '7d': '7 days', '30d': '30 days' };
export const RANGE_SHORT: Record<HealthRange, string> = { '24h': '24 h', '7d': '7 d', '30d': '30 d' };

/** Group sub-lines (Figma 2149:11379 / 10688 / 10814 / 10915). */
export const GROUP_SUBTITLES: Record<HealthComponentGroup, (n: number) => string> = {
  platform: (n) => `${n} service${n === 1 ? '' : 's'} · health checked every minute`,
  couriers: (n) => `${n} provider${n === 1 ? '' : 's'} · booking, tracking and COD settlement`,
  payments: (n) => `${n} provider${n === 1 ? '' : 's'} · checkout and payment callbacks`,
  messaging: (n) => `${n} provider${n === 1 ? '' : 's'} · SMS, email, ad feeds, custom domains and AI`,
};

export const INCIDENT_STATUS_LABELS: Record<IncidentStatus, string> = {
  investigating: 'Investigating',
  identified: 'Identified',
  monitoring: 'Monitoring',
  resolved: 'Resolved',
};
export const INCIDENT_STATUS_HINTS: Record<IncidentStatus, string> = {
  investigating: 'We know something is wrong',
  identified: 'We know the cause',
  monitoring: 'Fix is live, watching metrics',
  resolved: 'Closes the incident',
};
export const incidentStatusTone: Record<IncidentStatus, BadgeTone> = {
  investigating: 'warning',
  identified: 'warning',
  monitoring: 'info',
  resolved: 'success',
};
export const OPEN_STATUSES: IncidentOpenStatus[] = ['investigating', 'identified', 'monitoring'];

export const SEVERITY_SHORT: Record<IncidentSeverity, string> = { sev1: 'SEV-1', sev2: 'SEV-2', sev3: 'SEV-3' };
/** Dialog option titles + hints (Figma 2153:11184). */
export const SEVERITY_OPTIONS: Record<IncidentSeverity, { title: string; hint: string; detail: string }> = {
  sev1: { title: 'SEV-1 · Major', hint: 'Many shops can’t sell', detail: 'SEV-1 · major outage' },
  sev2: { title: 'SEV-2 · Partial', hint: 'Provider or feature degraded', detail: 'SEV-2 · partial outage' },
  sev3: { title: 'SEV-3 · Minor', hint: 'Slow or delayed', detail: 'SEV-3 · minor' },
};
export const severityTone: Record<IncidentSeverity, BadgeTone> = { sev1: 'danger', sev2: 'warning', sev3: 'neutral' };

export const CAUSE_HINTS: Record<IncidentCause, string> = {
  provider: 'A third-party API or gateway',
  code_or_deploy: 'A release or config change',
  infrastructure: 'Database, Redis, workers, storage',
  unknown: 'Still unclear after the fix',
};

/** "Pathao", "Queue · tracking" for any monitored component key. */
export function componentName(key: MonitoredComponentKey): string {
  if (key.startsWith('queue:')) return `Queue · ${key.slice(6)}`;
  return HEALTH_COMPONENTS.find((c) => c.key === key)?.name ?? key;
}

/** Every monitored component (Open incident multi-select): 20 cards then 15 queues. */
export const MONITORED_OPTIONS: { key: MonitoredComponentKey; label: string }[] = [
  ...HEALTH_COMPONENTS.map((c) => ({ key: c.key as MonitoredComponentKey, label: c.name })),
  ...QUEUE_NAMES.map((q) => ({ key: `queue:${q}` as MonitoredComponentKey, label: `Queue · ${q}` })),
];

/** "0.04%", "99.99%", "100%" (one decimal from the API; two kept when given). */
export function percent(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  return `${Number(value.toFixed(2))}%`;
}

/** "180 ms", "1.9 s". */
export function ms(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  if (value < 1000) return `${Math.round(value)} ms`;
  return `${Number((value / 1000).toFixed(1))} s`;
}

/** "45 s", "4 min", "2 h 10 min", "3 d 4 h". */
export function duration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || seconds < 0) return '—';
  if (seconds < 60) return `${Math.round(seconds)} s`;
  const m = Math.floor(seconds / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} d ${h % 24} h` : `${d} d`;
}

/** "12 s ago", "14 min ago". */
export function ago(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return '—';
  return `${duration(seconds)} ago`;
}

export function metricValue(m: HealthMetric): string {
  if (m.value === null) return '—';
  switch (m.unit) {
    case 'ms':
      return ms(m.value);
    case 'percent':
      return percent(m.value);
    case 'seconds_ago':
      return ago(m.value);
    case 'per_min':
    case 'count':
      return m.value.toLocaleString('en-IN');
  }
}

export const metricTone: Record<HealthMetric['tone'], string> = {
  default: 'text-text-primary',
  warning: 'text-warning',
  danger: 'text-danger',
};

export const queueTone: Record<QueueState, string> = {
  ok: 'text-text-primary',
  warn: 'text-warning',
  over_threshold: 'text-danger',
};
export const queueBar: Record<QueueState, string> = {
  ok: 'bg-brand-600',
  warn: 'bg-warning',
  over_threshold: 'bg-danger',
};

export function alertRuleLabel(rule: AlertRule): { label: string; tone: BadgeTone } {
  if (rule.state === 'no_data') return { label: 'No data', tone: 'neutral' };
  if (rule.state === 'ok') return { label: 'OK', tone: 'success' };
  const names = rule.firing_components.map((c) => (c.key.startsWith('queue:') ? c.key.slice(6) : c.name));
  return { label: names.length ? `Firing · ${names.join(', ')}` : 'Firing', tone: 'danger' };
}

const dayKey = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const hm = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false });
const dm = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: 'numeric', month: 'short' });

/** "09:40" in Dhaka. */
export function clock(iso: string | null | undefined): string {
  return iso ? hm.format(new Date(iso)) : '—';
}

/** "Today 09:40", "Yesterday 22:15", "17 Nov 14:02". */
export function when(iso: string | null | undefined, now = new Date()): string {
  if (!iso) return '—';
  const d = new Date(iso);
  const today = dayKey.format(now);
  const yesterday = dayKey.format(new Date(now.getTime() - 86_400_000));
  const k = dayKey.format(d);
  const prefix = k === today ? 'Today' : k === yesterday ? 'Yesterday' : dm.format(d);
  return `${prefix} ${hm.format(d)}`;
}

/** Dhaka wall-clock value for `<input type="datetime-local">` ("2026-11-28T12:20"). */
export function toDhakaInput(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
  const hour = get('hour') === '24' ? '00' : get('hour');
  return `${get('year')}-${get('month')}-${get('day')}T${hour}:${get('minute')}`;
}

/** Dhaka (UTC+6, no DST) wall-clock input value → ISO UTC; null when not a valid value. */
export function fromDhakaInput(value: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!m) return null;
  const [, y, mo, d, h, mi] = m.map(Number) as [number, number, number, number, number, number];
  const t = Date.UTC(y, mo - 1, d, h - 6, mi);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

export function initials(name: string | null | undefined): string {
  return (
    (name ?? '')
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((p) => p[0]!.toUpperCase())
      .join('') || '?'
  );
}

/** 409 `incident_conflict` / `incident_resolved` (P9A-27): the text stays; staff reload and try again (2154:11336). */
export function isIncidentConflict(error: unknown): boolean {
  return isApiError(error) && error.status === 409 && (error.code === 'incident_conflict' || error.code === 'incident_resolved');
}
