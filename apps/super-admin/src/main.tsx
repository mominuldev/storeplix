// PHASE-9D §2.2: first import, so no Zod schema is built before JIT (eval) is switched off.
import './lib/cspSafeZod';
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { AppRoutes } from './App';
import { AuthProvider } from './auth/AuthProvider';
import { initSentry, reportApiFailure } from './lib/sentry';
import { ToastProvider } from './lib/toast';
import './index.css';

// PHASE-9A §3.4: Sentry only when a DSN is configured (the SDK chunk is not even fetched otherwise).
void initSentry();

const queryClient = new QueryClient({
  // API 5xx / network errors only (`reportApiFailure` drops 4xx).
  queryCache: new QueryCache({ onError: (error) => reportApiFailure(error, 'query') }),
  mutationCache: new MutationCache({ onError: (error) => reportApiFailure(error, 'mutation') }),
  defaultOptions: {
    queries: { staleTime: 30_000, refetchOnWindowFocus: false },
  },
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <AuthProvider>
          <ToastProvider>
            <AppRoutes />
          </ToastProvider>
        </AuthProvider>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
