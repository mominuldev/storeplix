// PHASE-9D §2.2: first import, so no Zod schema is built before JIT (eval) is switched off.
import './lib/cspSafeZod';
import type { MeResponse } from '@storeplix/api-client';
import type { Store } from '@storeplix/types';
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { AppRoutes } from './App';
import { AuthProvider } from './auth/AuthProvider';
import { AppErrorBoundary } from './lib/AppErrorBoundary';
import { session } from './lib/session';
import { initSentry, reportApiFailure } from './lib/sentry';
import { storeKey } from './stores/useTenantStore';
import './index.css';

const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 30_000, refetchOnWindowFocus: false } },
  // PHASE-9A §3.4: API 5xx / network failures go to Sentry (no-op without a DSN).
  queryCache: new QueryCache({ onError: (error) => reportApiFailure(error, 'query') }),
  mutationCache: new MutationCache({ onError: (error) => reportApiFailure(error, 'mutation') }),
});

// PHASE-9A §3.4: loads the Sentry chunk only when VITE_SENTRY_DSN is set; tags are read when an event is sent.
void initSentry({
  scope: {
    getTenantId: session.getTenantId,
    getStoreId: () => queryClient.getQueryData<Store | null>(storeKey(session.getTenantId()))?.id,
    getUserId: () => queryClient.getQueryData<MeResponse>(['auth', 'me', session.getEpoch()])?.id,
  },
}).catch(() => undefined);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AppErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <AuthProvider>
            <AppRoutes />
          </AuthProvider>
        </BrowserRouter>
      </QueryClientProvider>
    </AppErrorBoundary>
  </StrictMode>,
);
