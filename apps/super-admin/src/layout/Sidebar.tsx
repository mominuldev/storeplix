import { healthStatusLine } from '@storeplix/types';
import { cn, Logo } from '@storeplix/ui';
import { LogOut } from 'lucide-react';
import { NavLink } from 'react-router';
import { useAuth } from '../auth/AuthProvider';
import { healthDot, statusLineTone } from '../health/format';
import { useHealthSummary } from '../health/queries';
import { roleLabel, useCan } from '../lib/permissions';
import { usePendingSenderIdCount } from '../sms/queries';
import { useSupportWaitingCount } from '../support/queries';
import { navGroups } from './nav';

function initials(name: string | undefined) {
  return (
    (name ?? '')
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((p) => p[0]!.toUpperCase())
      .join('') || '?'
  );
}

// Figma Platform Admin · PlatformSidebar 15:2 (instance 15:124) — 256 wide, dark (text-primary) to set it
// apart from the merchant admin; py 20 px 16, column gap 2; logo + "Platform admin" (gap 6, pb 12, pl 8);
// environment pill 15:9 (white/6, radius 8, px 12 py 8, 8px dot + Caption Medium white/85) then a 10px spacer;
// group headings pt 14 pb 6 pl 12; items px 12 py 9 gap 10, 18px icons (inactive icon white/60, label white/72
// Medium; active white/10 bg, Semibold); bottom user card (white/6, radius 10, px 12 py 10, gap 10).
// White-alpha fills are raw values in Figma.
export function Sidebar({ open, onNavigate }: { open: boolean; onNavigate: () => void }) {
  const { user, logout } = useAuth();
  const can = useCan();
  const health = useHealthSummary();
  const pendingSenderIds = usePendingSenderIdCount(can('manage_domains'));
  const supportWaiting = useSupportWaitingCount(can('manage_support'));
  const badges = {
    sender_ids_pending: pendingSenderIds,
    support_waiting: supportWaiting,
    open_incidents: health.data?.open_incidents_count,
  };
  // PHASE-9A §9 / Figma 2154:11498: live from the health summary (worst state wins; stale or unavailable = unknown).
  const status =
    health.enabled && health.isPending
      ? { dot: 'bg-text-muted', label: 'Production · checking status' }
      : { dot: healthDot[statusLineTone(health.data)], label: healthStatusLine(health.data) };
  return (
    <aside
      aria-label="Platform navigation"
      className={cn(
        'fixed inset-y-0 left-0 z-40 flex w-sidebar flex-col gap-0.5 overflow-y-auto bg-text-primary px-4 py-5 transition-transform lg:sticky lg:top-0 lg:h-dvh lg:translate-x-0',
        open ? 'translate-x-0' : '-translate-x-full',
      )}
    >
      <div className="flex flex-col gap-1.5 pb-3 pl-2">
        <Logo tone="inverse" height={28} />
        <span className="text-caption text-text-muted">Platform admin</span>
      </div>
      <NavLink
        to="/integration-health"
        onClick={onNavigate}
        className="flex items-center gap-2 rounded-md bg-white/6 px-3 py-2 outline-none hover:bg-white/10 focus-visible:shadow-focus"
      >
        <span aria-hidden data-testid="health-dot" className={cn('size-2 shrink-0 rounded-full', status.dot)} />
        <span className="truncate text-caption font-medium text-text-inverse/85">{status.label}</span>
      </NavLink>
      <div aria-hidden className="h-2.5 shrink-0" />
      <nav className="flex flex-col gap-0.5">
        {navGroups.map((group) => (
          <div key={group.heading} className="flex flex-col gap-0.5">
            <h2 className="pt-3.5 pb-1.5 pl-3 text-caption font-medium tracking-[0.72px] text-text-muted uppercase">{group.heading}</h2>
            {group.items.filter((item) => !item.permission || can(item.permission)).map((item) => {
              const Icon = item.icon;
              return (
                <NavLink
                  key={item.to}
                  to={item.to}
                  end={item.to === '/'}
                  onClick={onNavigate}
                  className={({ isActive }) =>
                    cn(
                      'flex h-[38px] shrink-0 items-center gap-2.5 rounded-md px-3 py-[9px] text-body text-text-inverse outline-none focus-visible:shadow-focus',
                      isActive ? 'bg-white/10 font-semibold' : 'font-medium hover:bg-white/6',
                    )
                  }
                >
                  {({ isActive }) => (
                    <>
                      <Icon className={cn('size-[18px] shrink-0', !isActive && 'opacity-60')} strokeWidth={2.25} aria-hidden />
                      <span className={cn('min-w-0 flex-1 truncate', !isActive && 'opacity-72')}>{item.label}</span>
                      {item.badge && !!badges[item.badge] && (
                        <span
                          className={cn(
                            'shrink-0 rounded-full px-[7px] py-px text-caption font-medium text-text-inverse tabular-nums',
                            item.badge === 'open_incidents' ? 'bg-accent-500' : 'bg-brand-600',
                          )}
                        >
                          <span className="sr-only">
                            {item.badge === 'support_waiting' ? ', waiting ' : item.badge === 'open_incidents' ? ', open incidents ' : ', pending '}
                          </span>
                          {badges[item.badge]!.toLocaleString('en-IN')}
                        </span>
                      )}
                    </>
                  )}
                </NavLink>
              );
            })}
          </div>
        ))}
      </nav>
      <div className="min-h-6 flex-1" />
      <div className="flex shrink-0 items-center gap-2.5 rounded-control bg-white/6 px-3 py-2.5">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-accent-500 text-caption font-medium text-text-inverse">
          {initials(user?.name)}
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-body font-semibold text-text-inverse" title={user?.email}>
            {user?.name}
          </span>
          <span className="truncate text-caption text-text-muted">{user ? `${roleLabel[user.platform_role]}${user.totp_enrolled ? ' · 2FA on' : ''}` : ''}</span>
        </span>
        <button
          type="button"
          onClick={() => void logout()}
          aria-label="Sign out"
          className="-mr-1 rounded-md p-1 text-text-muted outline-none hover:bg-white/10 hover:text-text-inverse focus-visible:shadow-focus"
        >
          <LogOut className="size-4" aria-hidden />
        </button>
      </div>
    </aside>
  );
}
