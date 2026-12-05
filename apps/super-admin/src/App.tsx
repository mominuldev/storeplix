import { Card } from '@storeplix/ui';
import type { PlatformPermission } from '@storeplix/types';
import { lazy, Suspense } from 'react';
import { Outlet, Route, Routes } from 'react-router';
import { RevenuePage } from './analytics/RevenuePage';
import { AuditLogPage } from './audit/AuditLogPage';
import { GuestRoute, ProtectedRoute } from './auth/ProtectedRoute';
import { BillingPage } from './billing/BillingPage';
import { Empty, LoadingRows } from './components/States';
import { DomainsPage } from './domains/DomainsPage';
import { HelpArticleEditorPage } from './help-articles/HelpArticleEditorPage';
import { HelpArticlesPage } from './help-articles/HelpArticlesPage';
import { ImpersonationsPage } from './impersonations/ImpersonationsPage';
import { AppShell } from './layout/AppShell';
import { PageHeader } from './layout/PageHeader';
import { useCan } from './lib/permissions';
import { MerchantDetailPage } from './merchants/MerchantDetailPage';
import { MerchantsPage } from './merchants/MerchantsPage';
import { AcceptInvitePage } from './pages/AcceptInvitePage';
import { DashboardPage } from './pages/DashboardPage';
import { LoginPage } from './pages/LoginPage';
import { SettingsPage } from './settings/SettingsPage';
import { SenderIdsPage } from './sms/SenderIdsPage';
import { SupportPage } from './support/SupportPage';
import { TeamPage } from './team/TeamPage';

function NotFound() {
  return (
    <>
      <PageHeader title="Page not found" />
      <Card>
        <Empty title="This page doesn’t exist" description="Use the navigation or the search above to find a shop, domain or invoice." />
      </Card>
    </>
  );
}

// PHASE-9A §9: observability screens are lazy chunks under src/health/**.
const IntegrationHealthPage = lazy(() => import('./health/IntegrationHealthPage').then((m) => ({ default: m.IntegrationHealthPage })));
const IncidentsPage = lazy(() => import('./health/IncidentsPage').then((m) => ({ default: m.IncidentsPage })));
const IncidentDetailPage = lazy(() => import('./health/IncidentDetailPage').then((m) => ({ default: m.IncidentDetailPage })));
// PHASE-9B §10: read-only backups page (lazy chunk under src/health/backups/**).
const BackupsPage = lazy(() => import('./health/backups/BackupsPage').then((m) => ({ default: m.BackupsPage })));
// PHASE-9D §7: Security hardening page (lazy chunk under src/security/**).
const SecurityPage = lazy(() => import('./security/SecurityPage').then((m) => ({ default: m.SecurityPage })));

/** Route gate: without the permission the page says so instead of rendering (the API answers 403 anyway). */
function RequirePermission({ permission, title }: { permission: PlatformPermission; title: string }) {
  const can = useCan();
  if (!can(permission)) {
    return (
      <>
        <PageHeader title={title} />
        <Card>
          <Empty title={`You don’t have access to ${title.toLowerCase()}`} description="Ask a super admin for the “View system health” permission." />
        </Card>
      </>
    );
  }
  return (
    <Suspense fallback={<LoadingRows label={`Loading ${title.toLowerCase()}`} />}>
      <Outlet />
    </Suspense>
  );
}

// Phase 8.1 super admin routes (PHASE-8-1-CONTRACT §7.1). No placeholder pages: unbuilt sections have no route.
export function AppRoutes() {
  return (
    <Routes>
      <Route path="/accept-invite" element={<AcceptInvitePage />} />
      <Route element={<GuestRoute />}>
        <Route path="/login" element={<LoginPage />} />
      </Route>
      <Route element={<ProtectedRoute />}>
        <Route element={<AppShell />}>
          <Route index element={<DashboardPage />} />
          <Route path="/merchants" element={<MerchantsPage />} />
          <Route path="/merchants/:id" element={<MerchantDetailPage />} />
          <Route path="/billing" element={<BillingPage />} />
          <Route path="/revenue" element={<RevenuePage />} />
          <Route path="/domains" element={<DomainsPage />} />
          <Route path="/sender-ids" element={<SenderIdsPage />} />
          {/* PHASE-8-9C §14: support queue (`manage_support`) and help content (`manage_help_content`). */}
          <Route path="/support" element={<SupportPage />} />
          <Route path="/support/:id" element={<SupportPage />} />
          <Route path="/help-articles" element={<HelpArticlesPage />} />
          <Route path="/help-articles/new" element={<HelpArticlesPage startNew />} />
          <Route path="/help-articles/:id" element={<HelpArticleEditorPage />} />
          {/* PHASE-9A §9: integration health and incidents (`view_system_health`; actions need `manage_incidents`). */}
          <Route element={<RequirePermission permission="view_system_health" title="Integration health" />}>
            <Route path="/integration-health" element={<IntegrationHealthPage />} />
            <Route path="/integration-health/incidents" element={<IncidentsPage />} />
            <Route path="/integration-health/incidents/:id" element={<IncidentDetailPage />} />
            <Route path="/integration-health/backups" element={<BackupsPage />} />
          </Route>
          {/* PHASE-9D §7 / P9D-29: Security hardening (`view_system_health`; findings `manage_incidents`). */}
          <Route element={<RequirePermission permission="view_system_health" title="Security hardening" />}>
            <Route path="/security" element={<SecurityPage />} />
          </Route>
          <Route path="/impersonations" element={<ImpersonationsPage />} />
          <Route path="/team" element={<TeamPage />} />
          <Route path="/audit-log" element={<AuditLogPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/settings/sms" element={<SettingsPage section="sms" />} />
          <Route path="*" element={<NotFound />} />
        </Route>
      </Route>
    </Routes>
  );
}
