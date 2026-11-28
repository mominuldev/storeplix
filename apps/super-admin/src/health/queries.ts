import type { HealthRange, IncidentFilters } from '@storeplix/types';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useCan } from '../lib/permissions';

/** Query keys for PHASE-9A integration health and incidents. */
export const healthKeys = {
  all: ['admin', 'observability'] as const,
  summary: ['admin', 'observability', 'summary'] as const,
  overview: (range: HealthRange) => ['admin', 'observability', 'overview', range] as const,
  incidents: ['admin', 'observability', 'incidents'] as const,
  incidentList: (filters: IncidentFilters) => ['admin', 'observability', 'incidents', 'list', filters] as const,
  incident: (id: string) => ['admin', 'observability', 'incidents', 'detail', id] as const,
  metrics: (id: string) => ['admin', 'observability', 'incidents', 'detail', id, 'metrics'] as const,
  owners: ['admin', 'observability', 'incidents', 'owners'] as const,
};

export const HEALTH_POLL_MS = 60_000;

/**
 * §5.3 summary — sidebar status line, nav badge, dashboard card. Polled every 60 s and on window focus (§9); every
 * staff role holds `view_system_health`, so it is only off for a session that somehow lacks it.
 */
export function useHealthSummary() {
  const can = useCan();
  const enabled = can('view_system_health');
  const query = useQuery({
    queryKey: healthKeys.summary,
    queryFn: () => api.admin.health.summary(),
    enabled,
    retry: false,
    staleTime: HEALTH_POLL_MS / 2,
    refetchInterval: HEALTH_POLL_MS,
    refetchOnWindowFocus: true,
  });
  return { ...query, enabled };
}
