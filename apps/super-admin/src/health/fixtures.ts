import {
  HEALTH_COMPONENTS,
  HEALTH_GROUP_LABELS,
  QUEUE_NAMES,
  type AlertRule,
  type HealthComponent,
  type HealthComponentGroup,
  type HealthComponentStatus,
  type HealthOverview,
  type HealthSummary,
  type Incident,
  type IncidentListMeta,
  type IncidentMetrics,
  type IncidentSummary,
  type QueueHealth,
} from '@storeplix/types';

// PHASE-9A test fixtures (shapes from packages/types; the "degraded" scenario of `health:fake`).
const NOW = Date.now();
const iso = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();

export function healthSummary(overrides: Partial<HealthSummary> = {}): HealthSummary {
  return {
    overall_status: 'operational',
    counts: { operational: 20, degraded: 0, down: 0, unknown: 0 },
    worst: [],
    open_incidents_count: 0,
    linked_incident_id: null,
    checked_at: iso(1),
    stale: false,
    highlights: [
      { key: 'api', name: 'API', group: 'platform', status: 'operational', uptime_percent_24h: 99.99, reason: null },
      { key: 'storefront', name: 'Storefront', group: 'platform', status: 'operational', uptime_percent_24h: 99.98, reason: null },
    ],
    ...overrides,
  };
}

export const degradedSummary = (overrides: Partial<HealthSummary> = {}) =>
  healthSummary({
    overall_status: 'degraded',
    counts: { operational: 19, degraded: 1, down: 0, unknown: 0 },
    worst: [{ key: 'pathao', name: 'Pathao', status: 'degraded', reason: 'p95 4.2 s' }],
    open_incidents_count: 1,
    linked_incident_id: 'INC1',
    highlights: [
      { key: 'pathao', name: 'Pathao', group: 'couriers', status: 'degraded', uptime_percent_24h: 97.4, reason: 'slow' },
      { key: 'api', name: 'API', group: 'platform', status: 'operational', uptime_percent_24h: 99.99, reason: null },
      { key: 'steadfast', name: 'Steadfast', group: 'couriers', status: 'operational', uptime_percent_24h: 99.98, reason: null },
    ],
    ...overrides,
  });

export function component(key: HealthComponent['key'], overrides: Partial<HealthComponent> = {}): HealthComponent {
  const def = HEALTH_COMPONENTS.find((c) => c.key === key)!;
  return {
    key,
    name: def.name,
    group: def.group,
    kind: def.kind,
    subtitle: def.kind === 'provider' ? `${def.name} API` : 'Platform service',
    status: 'operational',
    status_reason: null,
    uptime_percent: 99.9,
    sparkline: Array.from({ length: 24 }, (_, i) => ({ at: iso(60 * (24 - i)), status: 'operational' as const, value: 200 + i })),
    metrics: [
      { key: 'p95', label: 'p95 latency', value: 180, unit: 'ms', tone: 'default' },
      { key: 'error_rate', label: 'Error rate', value: 0.04, unit: 'percent', tone: 'default' },
    ],
    last_checked_at: iso(1),
    open_incident_id: null,
    merchants_connected: def.kind === 'provider' ? 1842 : null,
    ...overrides,
  };
}

function queue(name: QueueHealth['name'], overrides: Partial<QueueHealth> = {}): QueueHealth {
  return { name, description: `${name} jobs`, jobs: 3, oldest_job_age_seconds: 4, state: 'ok', failed_jobs_24h: 0, ...overrides };
}

export function alertRules(overrides: Partial<Record<AlertRule['key'], Partial<AlertRule>>> = {}): AlertRule[] {
  const base: AlertRule[] = [
    { key: 'api_5xx_rate', name: 'API 5xx rate', condition: 'Above 1% for 5 min', state: 'ok', firing_components: [], since: null },
    { key: 'api_p95_latency', name: 'API p95 latency', condition: 'Above 500 ms for 10 min', state: 'ok', firing_components: [], since: null },
    { key: 'queue_wait', name: 'Queue wait', condition: 'Oldest job waits over 5 min on any queue', state: 'firing', firing_components: [{ key: 'queue:tracking', name: 'Queue · tracking' }], since: iso(20) },
    { key: 'db_cpu', name: 'Database CPU', condition: 'Above 80% for 10 min', state: 'no_data', firing_components: [], since: null },
    { key: 'redis_memory', name: 'Redis memory', condition: 'Above 85%', state: 'ok', firing_components: [], since: null },
    { key: 'scheduler_heartbeat', name: 'Scheduler heartbeat', condition: 'No run for 3 min', state: 'ok', firing_components: [], since: null },
    { key: 'provider_down', name: 'Provider health', condition: '3 failed windows in a row', state: 'ok', firing_components: [], since: null },
  ];
  return base.map((r) => ({ ...r, ...overrides[r.key] }));
}

export function incidentSummary(overrides: Partial<IncidentSummary> = {}): IncidentSummary {
  return {
    id: 'INC1',
    number: 2411,
    reference: 'INC-2411',
    title: 'Pathao API latency degraded',
    severity: 'sev2',
    status: 'identified',
    source: 'alert',
    alert_rule: { key: 'provider_down', name: 'Provider health', component: 'pathao' },
    components: [
      { key: 'pathao', name: 'Pathao', status: 'degraded' },
      { key: 'queue:tracking', name: 'Queue · tracking', status: 'degraded' },
    ],
    owner: { id: 'U2', name: 'Tanvir Hasan' },
    started_at: iso(130),
    resolved_at: null,
    duration_seconds: 130 * 60,
    last_update: 'Pathao confirmed a degraded booking API.',
    last_update_at: iso(10),
    ...overrides,
  };
}

export function incident(overrides: Partial<Incident> = {}): Incident {
  return {
    ...incidentSummary(),
    opened_by: null,
    identified_at: iso(105),
    monitoring_at: null,
    impact_ended_at: null,
    cause: null,
    resolution_summary: null,
    alert_cleared_at: null,
    time_to_identify_seconds: 25 * 60,
    steps: [
      { status: 'investigating', reached_at: iso(128), by: null },
      { status: 'identified', reached_at: iso(105), by: { id: 'U2', name: 'Tanvir Hasan' } },
      { status: 'monitoring', reached_at: null, by: null },
      { status: 'resolved', reached_at: null, by: null },
    ],
    updates: [
      { id: 'UP1', kind: 'status_change', status: 'investigating', body: 'Pathao p95 latency crossed 2 s.', author: null, created_at: iso(128) },
      { id: 'UP2', kind: 'status_change', status: 'identified', body: 'Root cause narrowed to Pathao /orders.', author: { id: 'U2', name: 'Tanvir Hasan', platform_role: 'support' }, created_at: iso(105) },
      { id: 'UP3', kind: 'note', status: 'identified', body: '<b>12 tickets</b> mention late bookings.', author: { id: 'U3', name: 'Nusrat Jahan', platform_role: 'support' }, created_at: iso(60) },
    ],
    revision: 3,
    can: { update: true, resolve: true, note: true, edit: true },
    ...overrides,
  };
}

export function incidentMetrics(overrides: Partial<IncidentMetrics> = {}): IncidentMetrics {
  return {
    component: { key: 'pathao', name: 'Pathao' },
    from: iso(360),
    to: iso(0),
    started_at: iso(130),
    points: Array.from({ length: 72 }, (_, i) => ({ at: iso(360 - i * 5), error_rate_percent: i > 46 ? 3.8 : 0.2, p95_ms: i > 46 ? 4200 : 600 })),
    current_p95_ms: 4200,
    normal_p95_ms: 600,
    current_error_rate_percent: 3.8,
    p95_threshold_ms: 3000,
    error_rate_threshold_percent: 1,
    ...overrides,
  };
}

export function healthOverview(overrides: Partial<HealthOverview> = {}, status: Partial<Record<HealthComponent['key'], HealthComponentStatus>> = {}): HealthOverview {
  const groups = (Object.keys(HEALTH_GROUP_LABELS) as HealthComponentGroup[]).map((g) => ({
    key: g,
    name: HEALTH_GROUP_LABELS[g],
    components: HEALTH_COMPONENTS.filter((c) => c.group === g).map((c) =>
      component(c.key, status[c.key] ? { status: status[c.key]!, status_reason: status[c.key] === 'operational' ? null : `${c.name} reason`, uptime_percent: status[c.key] === 'unknown' ? null : 97.4 } : {}),
    ),
  }));
  return {
    range: '24h',
    summary: healthSummary(),
    groups,
    queues: {
      threshold_seconds: 300,
      warn_seconds: 180,
      over_threshold_count: 1,
      failed_jobs_24h: 23,
      checked_at: iso(1),
      queues: QUEUE_NAMES.map((q) =>
        q === 'tracking'
          ? queue(q, { jobs: 1284, oldest_job_age_seconds: 1080, state: 'over_threshold' })
          : q === 'webhooks-out'
            ? queue(q, { jobs: 54, oldest_job_age_seconds: 240, state: 'warn' })
            : queue(q),
      ),
    },
    alert_rules: alertRules(),
    recent_incidents: [incidentSummary()],
    incident_stats: { incidents_7d: 4, mean_time_to_resolve_seconds_7d: 25 * 60, platform_uptime_percent_30d: 99.87 },
    links: { sentry_url: 'https://sentry.example.com/org/storeplix', grafana_url: null },
    ...overrides,
  };
}

export function listMeta(overrides: Partial<IncidentListMeta> = {}): IncidentListMeta {
  return {
    next_cursor: null,
    prev_cursor: null,
    per_page: 25,
    counts: { all: 7, ongoing: 1, resolved: 6 },
    severity_counts: { sev1: 2, sev2: 3, sev3: 2 },
    stats: {
      ongoing: 1,
      incidents_30d: 7,
      incidents_30d_by_severity: { sev1: 2, sev2: 3, sev3: 2 },
      mean_time_to_resolve_seconds_30d: 25 * 60,
      uptime_percent_30d: 99.87,
    },
    ...overrides,
  };
}
