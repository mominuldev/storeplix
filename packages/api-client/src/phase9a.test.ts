import { describe, expect, it, vi } from 'vitest';
import {
  ALERT_RULE_KEYS, HEALTH_COMPONENTS, INCIDENT_AUDIT_ACTIONS, INCIDENT_SEVERITY_LABELS, QUEUE_NAMES, REQUEST_ID_PATTERN,
  healthStatusLine, incidentReference, isRedactedKey, maskPhones, redactForTelemetry, redactText,
  type MonitoredComponentKey, type PlatformPermission,
} from '@storeplix/types';
import { adminIncidentQuery, createApiClient, isApiError } from './index';

// PHASE-9A (§4–§11, §15): readiness, admin.health.*, admin.incidents.*, request id on ApiError, telemetry redaction.

function json(status: number, body?: unknown, headers: Record<string, string> = {}) {
  return new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

function setup(response: Response | (() => Response), tenant: string | null = 'T1') {
  const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async () => (typeof response === 'function' ? response() : response));
  const client = createApiClient({ baseUrl: 'http://api.test', fetch: fetchMock, getTenantId: () => tenant, csrf: false });
  const call = (i = 0) => {
    const init = fetchMock.mock.calls[i]![1]!;
    return {
      url: new URL(String(fetchMock.mock.calls[i]![0])),
      method: init.method ?? 'GET',
      body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body,
      headers: init.headers as Record<string, string>,
    };
  };
  return { client, call };
}

describe('PHASE-9A constants', () => {
  // Phase 9b added the `backups` component and three backup rules (phase9b.test.ts).
  it('catalogue: 9 internal + 12 providers, 15 queues, 10 rules', () => {
    expect(HEALTH_COMPONENTS.filter((c) => c.kind === 'internal')).toHaveLength(9);
    expect(HEALTH_COMPONENTS.filter((c) => c.kind === 'provider')).toHaveLength(12);
    expect(new Set(HEALTH_COMPONENTS.map((c) => c.key)).size).toBe(21);
    expect(QUEUE_NAMES).toHaveLength(15);
    expect(QUEUE_NAMES).toContain('webhooks-out');
    expect(ALERT_RULE_KEYS).toHaveLength(12); // + 3 backup (9b) + 2 audit chain (9d)
    const q: MonitoredComponentKey = 'queue:sms';
    expect(q).toBe('queue:sms');
    const perms: PlatformPermission[] = ['view_system_health', 'manage_incidents'];
    expect(perms).toHaveLength(2);
    expect(INCIDENT_AUDIT_ACTIONS).toContain('incident.resolved');
    expect(INCIDENT_SEVERITY_LABELS.sev2).toBe('SEV-2 Partial');
  });

  it('incident reference pads to 4 digits', () => {
    expect(incidentReference(42)).toBe('INC-0042');
    expect(incidentReference(12345)).toBe('INC-12345');
  });

  it('status line: unknown when stale or missing, down before degraded', () => {
    const counts = { operational: 10, degraded: 0, down: 0, unknown: 2 };
    expect(healthStatusLine(null)).toBe('Production · status unknown');
    expect(healthStatusLine({ overall_status: 'operational', counts, stale: true })).toBe('Production · status unknown');
    expect(healthStatusLine({ overall_status: 'operational', counts, stale: false })).toBe('Production · all systems normal');
    expect(healthStatusLine({ overall_status: 'degraded', counts: { ...counts, degraded: 2 }, stale: false })).toBe('Production · 2 degraded');
    expect(healthStatusLine({ overall_status: 'down', counts: { ...counts, degraded: 2, down: 1 }, stale: false })).toBe('Production · 1 down');
  });

  it('request id pattern', () => {
    expect(REQUEST_ID_PATTERN.test('01JD3Z8Q6V2K9X4M7N5P0R1S2T')).toBe(true);
    expect(REQUEST_ID_PATTERN.test('a3f9c2d1e4b5a6c7d8e9f0a1b2c3d4e5')).toBe(true);
    expect(REQUEST_ID_PATTERN.test('short')).toBe(false);
    expect(REQUEST_ID_PATTERN.test('bad id\nwith newline')).toBe(false);
  });
});

describe('PHASE-9A telemetry redaction (P9A-8)', () => {
  it('redacts secret keys, suffixes and header names in any case', () => {
    expect(isRedactedKey('Authorization')).toBe(true);
    expect(isRedactedKey('X-Storefront-Key')).toBe(true);
    expect(isRedactedKey('webhook_secret')).toBe(true);
    expect(isRedactedKey('smtp_password')).toBe(true);
    expect(isRedactedKey('idempotency_key')).toBe(false);
    expect(isRedactedKey('order_number')).toBe(false);
    const out = redactForTelemetry({
      password: 'hunter2', nested: { access_token: 'abc', otp: '123456', note: 'ok' },
      list: [{ api_secret: 's' }], phone: '+8801712345678', count: 3,
    });
    expect(out).toEqual({
      password: '[redacted]', nested: { access_token: '[redacted]', otp: '[redacted]', note: 'ok' },
      list: [{ api_secret: '[redacted]' }], phone: '+880********78', count: 3,
    });
  });

  it('masks BD mobiles and redacts token patterns inside text', () => {
    expect(maskPhones('call 01712345678 or +8801812345678')).toBe('call 017******78 or +88018******78');
    expect(maskPhones('order 123456789012')).toBe('order 123456789012');
    expect(redactText('Authorization: Bearer abc.def-ghi')).toBe('Authorization: Bearer [redacted]');
    expect(redactText('token 12|' + 'a'.repeat(40))).toBe('token [redacted]');
    expect(redactText('key sp_live_' + 'A1'.repeat(20))).toBe('key [redacted]');
    expect(redactText('GET /pay?token=xyz&order=5')).toBe('GET /pay?token=[redacted]&order=5');
    expect(redactText('card 4111 1111 1111 1111 ok')).toBe('card [redacted] ok');
    expect(redactText('at 1764300000000 ms')).toBe('at 1764300000000 ms');
  });

  it('stops at depth 8', () => {
    let deep: Record<string, unknown> = { v: 'x' };
    for (let i = 0; i < 12; i++) deep = { d: deep };
    expect(JSON.stringify(redactForTelemetry(deep))).toContain('[truncated]');
  });
});

describe('PHASE-9A api-client', () => {
  it('readiness is anonymous GET /health/ready; 503 not_ready carries checks and the request id', async () => {
    const ok = setup(json(200, { data: { status: 'ready', version: '1', time: 't', checks: [] } }));
    await ok.client.readiness();
    expect(ok.call(0).url.pathname).toBe('/api/v1/health/ready');
    expect(ok.call(0).headers['X-Tenant-Id']).toBeUndefined();

    const bad = setup(json(503, { error: { code: 'not_ready', message: 'Not ready', details: { checks: [{ name: 'redis', status: 'fail', duration_ms: 2000 }] } } }, { 'X-Request-Id': 'req-12345678' }));
    const err = await bad.client.readiness().catch((e: unknown) => e);
    expect(isApiError(err) && err.code).toBe('not_ready');
    expect(isApiError(err) && err.requestId).toBe('req-12345678');
    expect(isApiError(err) && err.details?.checks).toEqual([{ name: 'redis', status: 'fail', duration_ms: 2000 }]);
  });

  it('health overview sends range; summary; no tenant header', async () => {
    const { client, call } = setup(() => json(200, { data: {} }));
    await client.admin.health.overview('7d');
    expect(call(0).url.pathname).toBe('/api/v1/admin/health');
    expect(call(0).url.searchParams.get('range')).toBe('7d');
    await client.admin.health.overview();
    expect(call(1).url.searchParams.get('range')).toBe('24h');
    await client.admin.health.summary();
    expect(call(2).url.pathname).toBe('/api/v1/admin/health/summary');
    for (let i = 0; i <= 2; i++) expect(call(i).headers['X-Tenant-Id']).toBeUndefined();
  });

  it('incident query drops tab all', () => {
    expect(adminIncidentQuery({ tab: 'all', severity: 'sev1' })).toEqual({ 'filter[status]': undefined, 'filter[severity]': 'sev1', cursor: undefined, per_page: undefined });
    expect(adminIncidentQuery({ tab: 'ongoing', cursor: 'c1' })).toMatchObject({ 'filter[status]': 'ongoing', cursor: 'c1' });
  });

  it('incidents list falls back to an empty meta', async () => {
    const { client, call } = setup(json(200, { data: [] }));
    const page = await client.admin.incidents.list({ tab: 'resolved' });
    expect(call(0).url.pathname).toBe('/api/v1/admin/incidents');
    expect(call(0).url.searchParams.get('filter[status]')).toBe('resolved');
    expect(page.meta.counts).toEqual({ all: 0, ongoing: 0, resolved: 0 });
    expect(page.meta.stats.uptime_percent_30d).toBeNull();
  });

  it('open, edit, post update, note, resolve, metrics, owners', async () => {
    const { client, call } = setup(() => json(200, { data: {} }));
    await client.admin.incidents.open({ title: 'Pathao API errors', severity: 'sev2', components: ['pathao', 'queue:bulk'], status: 'investigating', body: 'Bookings fail with 502.' });
    expect(call(0)).toMatchObject({ method: 'POST', body: { title: 'Pathao API errors', severity: 'sev2', components: ['pathao', 'queue:bulk'], status: 'investigating', body: 'Bookings fail with 502.' } });
    await client.admin.incidents.update('I1', { revision: 2, owner_id: null });
    expect(call(1)).toMatchObject({ method: 'PATCH', body: { revision: 2, owner_id: null } });
    expect(call(1).url.pathname).toBe('/api/v1/admin/incidents/I1');
    await client.admin.incidents.postUpdate('I1', { revision: 3, status: null, body: 'Still waiting on Pathao.' });
    expect(call(2)).toMatchObject({ method: 'POST', body: { revision: 3, status: null, body: 'Still waiting on Pathao.' } });
    expect(call(2).url.pathname).toBe('/api/v1/admin/incidents/I1/updates');
    await client.admin.incidents.addNote('I1', { body: 'Pinged their ops channel.' });
    expect(call(3).url.pathname).toBe('/api/v1/admin/incidents/I1/notes');
    expect(call(3).body).toEqual({ body: 'Pinged their ops channel.' });
    await client.admin.incidents.resolve('I1', { revision: 4, impact_ended_at: '2026-11-28T10:00:00Z', cause: 'provider', summary: 'Pathao fixed their gateway.' });
    expect(call(4)).toMatchObject({ method: 'POST', body: { revision: 4, impact_ended_at: '2026-11-28T10:00:00Z', cause: 'provider', summary: 'Pathao fixed their gateway.' } });
    await client.admin.incidents.metrics('I1');
    expect(call(5).url.pathname).toBe('/api/v1/admin/incidents/I1/metrics');
    await client.admin.incidents.owners();
    expect(call(6).url.pathname).toBe('/api/v1/admin/incidents/owners');
    for (let i = 0; i <= 6; i++) expect(call(i).headers['X-Tenant-Id']).toBeUndefined();
  });

  it('409 incident_conflict exposes the request id', async () => {
    const { client } = setup(json(409, { error: { code: 'incident_conflict', message: 'Changed' } }, { 'X-Request-Id': '01JD3Z8Q6V2K9X4M7N5P0R1S2T' }));
    const err = await client.admin.incidents.postUpdate('I1', { revision: 1, status: 'monitoring', body: 'Fix deployed, watching.' }).catch((e: unknown) => e);
    expect(isApiError(err) && err.status).toBe(409);
    expect(isApiError(err) && err.requestId).toBe('01JD3Z8Q6V2K9X4M7N5P0R1S2T');
  });
});
