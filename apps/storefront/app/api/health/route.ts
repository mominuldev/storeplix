import type { HealthStatus } from '@storeplix/types';
import { appRelease } from '@/lib/sentry-config';

/**
 * PHASE-9A §4.4: storefront liveness for `health:check` and the compose healthcheck. No API call, no tenant
 * resolution (the proxy passes this path through untouched), nothing about the host or configuration in the body.
 */
export const dynamic = 'force-dynamic';

export function GET(): Response {
  const body: { data: HealthStatus } = { data: { status: 'ok', version: appRelease() ?? 'dev', time: new Date().toISOString() } };
  return Response.json(body, { headers: { 'Cache-Control': 'no-store' } });
}

export function HEAD(): Response {
  return new Response(null, { headers: { 'Cache-Control': 'no-store' } });
}
