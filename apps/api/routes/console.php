<?php

use App\Domain\Admin\Impersonation\Console\CloseImpersonations;
use App\Domain\Admin\Suspension\Console\CheckSuspensions;
use App\Domain\Observability\Health\HealthState;
use Illuminate\Console\Application;
use Illuminate\Support\Facades\Schedule;

// D3: expired Sanctum tokens are pruned daily (24h after expiry).
Schedule::command('sanctum:prune-expired --hours=24')->daily();

// Phase 7 (PHASE-7 §4, §12): billing lifecycle hourly (trial ends, renewals, past_due, expiry, domain detachment) and
// the platform payment reconciler. `subscriptions:end-trials` stays as an ops alias, no longer scheduled.
Schedule::command('billing:run')->hourly()->withoutOverlapping();
Schedule::command('billing:reconcile-payments')->everyFiveMinutes()->withoutOverlapping();

// Phase 4: bulk-data retention.
Schedule::command('data:prune-imports')->daily();
Schedule::command('data:expire-exports')->hourly();

// Phase 5a: carts, idempotency keys and order confirmation tokens.
Schedule::command('carts:prune')->daily();
Schedule::command('idempotency:prune')->hourly();
Schedule::command('orders:expire-confirmation-tokens')->daily();

// Phase 5b-4: generated invoices / labels live 24 h.
Schedule::command('documents:prune')->hourly();

// Phase 5b-2: online payments (PHASE-5B §3; discovery on the platform connection, one tenant job each).
Schedule::command('payments:expire')->everyMinute()->withoutOverlapping();
Schedule::command('payment-links:expire')->everyMinute()->withoutOverlapping();
Schedule::command('payments:reconcile')->everyFiveMinutes()->withoutOverlapping();
Schedule::command('payments:refund-status')->everyTenMinutes()->withoutOverlapping();
Schedule::command('webhooks:prune')->daily();

// Phase 5b-3: couriers (P5B-38 poll every 15 min, P5B-33 unknown booking outcomes every 2 min).
Schedule::command('couriers:sync')->everyFifteenMinutes()->withoutOverlapping();
Schedule::command('couriers:reconcile-bookings')->everyTwoMinutes()->withoutOverlapping();

// Phase 6: custom domains (PHASE-6 §2.2, §11; discovery on the platform connection, one tenant job each).
Schedule::command('domains:check')->everyMinute()->withoutOverlapping();
Schedule::command('domains:reconcile-provider')->dailyAt('03:30')->timezone('Asia/Dhaka')->withoutOverlapping()
    ->when(fn () => ! config('domains.fake'));

// Phase 8.1 (PHASE-8-1 §4.4, owner API-3): impersonation expiry. Registered here (no Admin console provider owned by API-3).
Application::starting(fn (Application $artisan) => $artisan->resolve(CloseImpersonations::class));
Schedule::command('admin:close-impersonations')->everyFiveMinutes()->withoutOverlapping();

// Phase 8.1 (PHASE-8-1 §4.4): repair store/tenant suspension mismatches (owner API-2).
Application::starting(fn (Application $artisan) => $artisan->resolve(CheckSuspensions::class));
Schedule::command('admin:check-suspensions')->hourly()->withoutOverlapping();

// Phase 8.2 (PHASE-8-2 P82-3): nightly analytics; hourly catch-up at :20 Dhaka, in-process (no queue). The first run
// after midnight does the work; a run with nothing missing exits at once.
Schedule::command('analytics:aggregate')->hourlyAt(20)->timezone('Asia/Dhaka')->withoutOverlapping(60)->onOneServer()->runInBackground();

// Phase 8.4 (PHASE-8-4 §4.4, owner API-HOOKS): outbound webhook retry sweep, delivery log retention (30 d, Q135) and
// auto-disable of endpoints failing for 72 h (P84-11). Discovery on the platform connection, work per tenant.
Schedule::command('webhooks:dispatch-due')->everyMinute()->withoutOverlapping();
Schedule::command('webhooks:prune-deliveries')->dailyAt('04:10')->timezone('Asia/Dhaka')->withoutOverlapping();
Schedule::command('webhooks:auto-disable')->hourly()->withoutOverlapping();

// Phase 8.5 (PHASE-8-5 §5.1, P85-16, P85-28): start due campaigns / resume paused ones every minute, mark stuck sends
// `unknown` every 5 minutes, prune recipients after 13 months. Discovery on the platform connection, work per tenant.
Schedule::command('campaigns:dispatch-due')->everyMinute()->withoutOverlapping();
Schedule::command('campaigns:reap-stuck')->everyFiveMinutes()->withoutOverlapping();
Schedule::command('campaigns:prune-recipients')->dailyAt('04:30')->timezone('Asia/Dhaka')->withoutOverlapping();

// Phase 8.6 (PHASE-8-6 P86-23): detect abandoned checkouts every 5 minutes, resume due waiting runs every minute, mark
// stuck sends `unknown` every 5 minutes, prune runs (90 d) and conversions (13 months) daily. Discovery on the platform
// connection, work per tenant.
Schedule::command('automations:detect-abandoned')->everyFiveMinutes()->withoutOverlapping();
Schedule::command('automations:resume-due')->everyMinute()->withoutOverlapping();
Schedule::command('automations:reap-stuck')->everyFiveMinutes()->withoutOverlapping();
Schedule::command('automations:prune-runs')->dailyAt('04:40')->timezone('Asia/Dhaka')->withoutOverlapping();

// Phase 8.7 (PHASE-8-7 §6.2, §9): "Repeat every month" occurrences hourly; unattached receipts pruned daily (24 h).
// Discovery on the platform connection, work per tenant.
Schedule::command('expenses:repeat')->hourly()->withoutOverlapping();
Schedule::command('expenses:prune-receipts')->dailyAt('03:30')->timezone('UTC')->withoutOverlapping();

// Phase 8.8a (PHASE-8-8 §9): stale `checking` holds re-checked every 5 minutes; OTPs (24 h) and decision-log rows
// (13 months) pruned daily. Discovery on the platform connection, work per tenant.
Schedule::command('fraud:resolve-stale')->everyFiveMinutes()->withoutOverlapping();
Schedule::command('fraud:prune')->dailyAt('03:50')->timezone('UTC')->withoutOverlapping();

// PHASE-8-9A P89A-21 / §8.2: SMS log previews nulled after 90 days; finished sender-ID trade licences pruned after 180 days.
Schedule::command('sms:prune-previews')->dailyAt('03:10')->timezone('Asia/Dhaka')->withoutOverlapping();
Schedule::command('sms:prune-sender-documents')->dailyAt('03:20')->timezone('Asia/Dhaka')->withoutOverlapping();
// PHASE-8-9B §4.7, P89B-22: gateway balances every 15 min, due broadcasts every minute, recipients pruned after 13 months.
Schedule::command('sms:fetch-balances')->everyFifteenMinutes()->withoutOverlapping();
Schedule::command('sms:run-broadcasts')->everyMinute()->withoutOverlapping();
Schedule::command('sms:prune-broadcast-recipients')->dailyAt('03:30')->timezone('Asia/Dhaka')->withoutOverlapping();

// Phase 8.8e (PHASE-8-8E P88E-18): Inbox retention — conversations > 24 months, expired chat sessions / links, stale uploads.
Schedule::command('inbox:prune')->dailyAt('03:40')->timezone('UTC')->withoutOverlapping();

// Phase 8.9c help center + support tickets (PHASE-8-9C §7.1, §7.3, P89C-16, P89C-22).
Schedule::command('help:publish-scheduled')->everyMinute()->withoutOverlapping();
Schedule::command('help:prune-media')->dailyAt('03:15')->timezone('UTC')->withoutOverlapping();
Schedule::command('help:prune-views')->dailyAt('03:25')->timezone('UTC')->withoutOverlapping();
Schedule::command('support:close-resolved')->hourly()->withoutOverlapping();
Schedule::command('support:prune')->dailyAt('03:45')->timezone('UTC')->withoutOverlapping();
// Phase 8.9d part A (PHASE-8-9D §12): tracking retry sweep every minute and retention daily; feeds hourly full sync and
// 5-minute deltas; integration health (token expiry, plan access) nightly. Discovery on the platform connection, work
// per tenant.
Schedule::command('tracking:dispatch-due')->everyMinute()->withoutOverlapping();
Schedule::command('tracking:prune')->dailyAt('03:15')->timezone('Asia/Dhaka')->withoutOverlapping();
Schedule::command('feeds:sync')->hourly()->withoutOverlapping();
Schedule::command('feeds:sync-deltas')->everyFiveMinutes()->withoutOverlapping();
Schedule::command('integrations:health')->dailyAt('03:00')->timezone('Asia/Dhaka')->withoutOverlapping();
// Phase 8.9d part B (PHASE-8-9D §12): AI retention (photo results 7 d, kept originals 30 d, generations 90 d) and stuck
// generations (failed + refunded), per tenant.
Schedule::command('ai:prune')->dailyAt('03:35')->timezone('Asia/Dhaka')->withoutOverlapping();

// Phase 9a observability (PHASE-9A §10.3): scheduler heartbeat, internal checks + provider status every minute, the
// alert evaluator right after, 5-minute samples, daily pruning (samples 30 d, probe rows 7 d). `health:fake` is manual.
Schedule::call(fn () => app(HealthState::class)->beat())->everyMinute()->name('observability:heartbeat')->onOneServer();
Schedule::command('health:check')->everyMinute()->withoutOverlapping(2)->onOneServer()->runInBackground();
Schedule::command('alerts:evaluate')->everyMinute()->withoutOverlapping(2)->onOneServer();
Schedule::command('health:rollup')->everyFiveMinutes()->withoutOverlapping()->onOneServer();
Schedule::command('health:prune')->dailyAt('03:55')->timezone('UTC')->withoutOverlapping()->onOneServer();

// Phase 9b backups (PHASE-9B §8.3): prune old archive-check runs (90 d) and status snapshots (7 d). Backups, drills and
// reports run on the backup host (systemd timers), never here; `backups:fake`, `verify-restore`, `export-tenant-rows`
// and `record-tenant-recovery` are manual.
Schedule::command('backups:prune')->dailyAt('04:05')->timezone('UTC')->withoutOverlapping()->onOneServer();

// Phase 9c (PHASE-9C §3.2): audit_logs monthly partitions, 3 months ahead, through the owner's definer function.
Schedule::command('audit:ensure-partitions --months=3')->dailyAt('02:50')->timezone('UTC')->withoutOverlapping()->onOneServer();

// Phase 9d-A (PHASE-9D §2.5): CSP report groups from Redis into csp_violation_counts every 5 minutes (the last 3 UTC
// hours, totals set, idempotent); rows older than 30 days pruned daily.
Schedule::command('security:flush-csp-reports')->everyFiveMinutes()->withoutOverlapping()->onOneServer();
Schedule::command('security:prune-csp-reports')->dailyAt('04:15')->timezone('UTC')->withoutOverlapping()->onOneServer();

// Phase 9d-B (PHASE-9D §4.3 – §4.5, P9D-16, P9D-19, P9D-20, P9D-24): audit chain sealing (every minute), checkpoints +
// anchor (daily 00:15 UTC), verification (incremental nightly 03:00 Dhaka except Friday, full Friday 03:00 Dhaka), the
// verification timeout reaper, and the dependency-audit pull (hourly). All on one server.
Schedule::command('audit:seal')->everyMinute()->withoutOverlapping(5)->onOneServer();
Schedule::command('audit:anchor')->dailyAt('00:15')->timezone('UTC')->withoutOverlapping()->onOneServer();
Schedule::command('audit:verify-chain --scope=incremental')->days([0, 1, 2, 3, 4, 6])->at('03:00')->timezone('Asia/Dhaka')->withoutOverlapping(240)->onOneServer()->runInBackground();
Schedule::command('audit:verify-chain --scope=full')->fridays()->at('03:00')->timezone('Asia/Dhaka')->withoutOverlapping(720)->onOneServer()->runInBackground();
Schedule::command('audit:reap-verifications')->everyFiveMinutes()->withoutOverlapping()->onOneServer();
Schedule::command('security:pull-dependency-audit')->hourly()->withoutOverlapping()->onOneServer();
