import type { HealthComponent, HealthComponentKey, HealthComponentStatus, HealthRange, IncidentSeverity, IncidentStatus } from '@storeplix/types';
import { Badge, LineChart, ProviderLogo, cn, type ChartTone, type ProviderLogoId } from '@storeplix/ui';
import {
  BarChart3,
  Box,
  ChevronLeft,
  Clock,
  Database,
  LayoutGrid,
  Mail,
  MessageSquare,
  Package,
  Plug,
  Printer,
  Share2,
  Shield,
  ShoppingCart,
  Sparkles,
  Store,
  Wallet,
  type LucideIcon,
} from 'lucide-react';
import { Link } from 'react-router';
import {
  HEALTH_STATUS_LABELS,
  INCIDENT_STATUS_LABELS,
  RANGE_SHORT,
  SEVERITY_SHORT,
  healthStatusTone,
  incidentStatusTone,
  metricTone,
  metricValue,
  percent,
  severityTone,
} from './format';

// StatusPill 31:6633 (Badge size sm) in the health / incident tones.
export function HealthStatusBadge({ status }: { status: HealthComponentStatus }) {
  return (
    <Badge size="sm" tone={healthStatusTone[status]}>
      {HEALTH_STATUS_LABELS[status]}
    </Badge>
  );
}

export function IncidentStatusBadge({ status }: { status: IncidentStatus }) {
  return (
    <Badge size="sm" tone={incidentStatusTone[status]}>
      {INCIDENT_STATUS_LABELS[status]}
    </Badge>
  );
}

export function SeverityBadge({ severity }: { severity: IncidentSeverity }) {
  return (
    <Badge size="sm" tone={severityTone[severity]}>
      {SEVERITY_SHORT[severity]}
    </Badge>
  );
}

const LOGOS: Partial<Record<HealthComponentKey, ProviderLogoId>> = {
  steadfast: 'steadfast',
  pathao: 'pathao',
  redx: 'redx',
  bkash: 'bkash',
  sslcommerz: 'sslcommerz',
};
const ICONS: Record<HealthComponentKey, LucideIcon> = {
  api: Plug,
  storefront: Store,
  merchant_dashboard: LayoutGrid,
  scheduler: Clock,
  postgres: Database,
  redis: BarChart3,
  gotenberg: Printer,
  object_storage: Box,
  // Figma 2157:12177 icon/package.
  backups: Package,
  steadfast: Plug,
  pathao: Plug,
  redx: Plug,
  bkash: Wallet,
  sslcommerz: Wallet,
  nagad: Wallet,
  sms: MessageSquare,
  email: Mail,
  meta: Share2,
  google_merchant: ShoppingCart,
  cloudflare: Shield,
  anthropic: Sparkles,
};

/** Card logo tile (Figma 2154:11371: 36 px, radius 8, brand-50 + 18 px icon; provider marks where we have them). */
export function ComponentIcon({ componentKey, className }: { componentKey: HealthComponentKey | string; className?: string }) {
  const logo = LOGOS[componentKey as HealthComponentKey];
  if (logo) return <ProviderLogo provider={logo} size="sm" className={cn('size-9 rounded-md', className)} />;
  const Icon = ICONS[componentKey as HealthComponentKey] ?? Plug;
  return (
    <span aria-hidden className={cn('flex size-9 shrink-0 items-center justify-center rounded-md bg-brand-50 text-brand-600', className)}>
      <Icon className="size-[18px]" />
    </span>
  );
}

const sparkTone: Record<HealthComponentStatus, ChartTone> = { operational: 'brand', degraded: 'warning', down: 'danger', unknown: 'soft' };

/** 24-point sparkline (Figma "Sparkline 24 h", 40 px): p95 per slice; no data = a flat soft line. */
export function Sparkline({ component }: { component: HealthComponent }) {
  const values = component.sparkline.map((p) => p.value);
  const empty = values.every((v) => v === null);
  return (
    <LineChart
      bare
      caption={`${component.name} · p95 over the range`}
      height={40}
      labels={component.sparkline.map((p) => p.at)}
      series={[
        {
          name: 'p95',
          values: empty ? component.sparkline.map(() => 0) : values,
          tone: sparkTone[component.status],
          area: true,
        },
      ]}
      formatValue={(n) => `${Math.round(n)} ms`}
    />
  );
}

const noteTone: Record<HealthComponentStatus, string> = {
  operational: '',
  degraded: 'bg-warning-bg text-warning',
  down: 'bg-danger-bg text-danger',
  unknown: 'bg-surface-subtle text-text-secondary',
};

// Provider / service card (Figma 2149:11532, states 2154:11368): card radius 16, p 16, gap 12; head (tile, name
// Body/14 Semibold, subtitle Caption muted); uptime Heading/20 + "uptime · {range}" + status pill; sparkline; metric
// rows (Caption, label secondary, value Medium, tone warning/danger); note strip when not operational. Degraded and
// down cards carry a status border (Pathao in 2149:10653).
export function ComponentCard({ component: c, range }: { component: HealthComponent; range: HealthRange }) {
  return (
    <article
      aria-label={c.name}
      data-status={c.status}
      className={cn(
        'flex min-w-0 flex-col gap-3 rounded-card border bg-surface-card p-4 shadow-elevation-1',
        c.status === 'degraded' ? 'border-warning' : c.status === 'down' ? 'border-danger' : 'border-border-default',
      )}
    >
      <div className="flex items-center gap-2.5">
        <ComponentIcon componentKey={c.key} />
        <div className="flex min-w-0 flex-1 flex-col">
          <h3 className="truncate text-body font-semibold text-text-primary">{c.name}</h3>
          <span className="truncate text-caption text-text-muted">{c.subtitle}</span>
        </div>
      </div>
      <div className="flex items-center justify-between gap-2">
        <div className="flex flex-col">
          <span className={cn('text-heading tabular-nums', c.status === 'degraded' ? 'text-warning' : c.status === 'down' ? 'text-danger' : 'text-text-primary')}>
            {percent(c.uptime_percent)}
          </span>
          <span className="text-caption text-text-muted">uptime · {RANGE_SHORT[range]}</span>
        </div>
        <HealthStatusBadge status={c.status} />
      </div>
      <Sparkline component={c} />
      <dl className="flex flex-col gap-1.5 text-caption">
        {c.metrics.map((m) => (
          <div key={m.key} className="flex items-center justify-between gap-2">
            <dt className="truncate text-text-secondary">{m.label}</dt>
            <dd className={cn('shrink-0 font-medium tabular-nums', metricTone[m.tone])}>{metricValue(m)}</dd>
          </div>
        ))}
        {c.merchants_connected !== null && !c.metrics.some((m) => m.key === 'merchants_connected') && (
          <div className="flex items-center justify-between gap-2">
            <dt className="truncate text-text-secondary">Merchants connected</dt>
            <dd className="shrink-0 font-medium text-text-primary tabular-nums">{c.merchants_connected.toLocaleString('en-IN')}</dd>
          </div>
        )}
      </dl>
      {c.status !== 'operational' && c.status_reason && (
        <p className={cn('rounded-md px-2.5 py-2 text-caption font-medium', noteTone[c.status])}>{c.status_reason}</p>
      )}
    </article>
  );
}

const statTile = {
  brand: 'bg-brand-50 text-brand-600',
  warning: 'bg-warning-bg text-warning',
  danger: 'bg-danger-bg text-danger',
} as const;

// Stat tiles 2152:11091 / 2151:11660: KpiTile layout (card radius 16, px 20 py 18, gap 8) with a 28 px tinted icon tile
// (brand / warning / danger as drawn), Heading/32 value, caption (tone for "Since 09:40 · ongoing", "Normal 600 ms").
export function StatCard({
  icon,
  tone = 'brand',
  label,
  value,
  hint,
  hintTone = 'muted',
}: {
  icon: React.ReactNode;
  tone?: keyof typeof statTile;
  label: string;
  value: React.ReactNode;
  hint?: React.ReactNode;
  hintTone?: 'muted' | 'warning' | 'danger' | 'success';
}) {
  return (
    <section aria-label={label} className="flex min-w-0 flex-col gap-2 rounded-card border border-border-default bg-surface-card px-5 py-[18px] shadow-elevation-1">
      <div className="flex items-center gap-2.5">
        <span aria-hidden className={cn('flex size-7 shrink-0 items-center justify-center rounded-md [&_svg]:size-4', statTile[tone])}>
          {icon}
        </span>
        <span className="truncate text-body font-medium text-text-secondary">{label}</span>
      </div>
      <span className="text-heading-32 text-text-primary tabular-nums">{value}</span>
      {hint && (
        <span
          className={cn(
            'text-caption break-words',
            hintTone === 'muted' ? 'text-text-muted' : hintTone === 'warning' ? 'text-warning' : hintTone === 'danger' ? 'text-danger' : 'text-success',
          )}
        >
          {hint}
        </span>
      )}
    </section>
  );
}

/** Breadcrumb 2151:11606: ‹ Integration health / Incidents / INC-n. */
export function HealthBreadcrumb({ items }: { items: { label: string; to?: string }[] }) {
  return (
    <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1.5 text-body">
      <ChevronLeft aria-hidden className="size-4 shrink-0 text-brand-600" />
      {items.map((item, i) => (
        <span key={item.label} className="flex min-w-0 items-center gap-1.5">
          {i > 0 && <span className="text-text-muted">/</span>}
          {item.to ? (
            <Link to={item.to} className="truncate font-medium text-brand-600 hover:underline">
              {item.label}
            </Link>
          ) : (
            <span className="truncate text-text-secondary">{item.label}</span>
          )}
        </span>
      ))}
    </nav>
  );
}
