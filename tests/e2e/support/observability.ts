import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, type Page } from '@playwright/test';
import { adminApi, type AdminSession } from './admin';
import { API_DIR, E2E_ROOT, tinker } from './api';

/**
 * PHASE-9A §14.1 QA helpers: seed health data with `php artisan health:fake`, refresh / age the live state, and
 * seed or remove QA incidents. Every incident a spec creates carries `QA9A` in its title so `cleanupQaIncidents()` can
 * remove exactly those (the dev DB is shared).
 *
 * The API's `health:check` probes come from env (run the specs with the same OBSERVABILITY_* env as the API, see
 * TESTING.md "Phase 9a"); without them the storefront / merchant cards show "down" but nothing here depends on it.
 */
export type Scenario = 'normal' | 'degraded' | 'outage';

export function artisan(...args: string[]): string {
  const docker = process.env.E2E_ARTISAN === 'docker';
  if (docker) return execFileSync('docker', ['compose', 'exec', '-T', 'api', 'php', 'artisan', ...args], { cwd: resolve(E2E_ROOT, '../..'), stdio: 'pipe' }).toString();
  return execFileSync('php', ['artisan', ...args], { cwd: API_DIR, stdio: 'pipe', timeout: 120_000 }).toString();
}

/**
 * Seeds 30 days of samples + live state for the scenario and holds it (health:check replays it).
 * `reset` (default) first removes the provider + HTTP minute windows of the last 2 h: `health:fake` increments them and
 * `--clear` keeps them, so without this a previous scenario's calls still decide provider status (P9A-QA-1).
 * `days` (default 30) only rewrites that many days of samples (older ones stay): a 30-day seed holds the dev sqlite write
 * lock ~10 s on a busy machine, longer than its 5 s busy_timeout, so the screens' requests could fail mid-seed.
 */
export function healthFake(scenario: Scenario, o: { reset?: boolean; days?: number } = {}): void {
  if (o.reset !== false) resetWindows();
  const days = o.days ?? 30;
  if (!Number.isInteger(days) || days < 1 || days > 30) throw new Error('days');
  artisan('health:fake', `--scenario=${scenario}`, `--days=${days}`, '--hold');
  forgetOverviewCache();
}

/** Forgets `obs:prov:{provider}:{minute}` and `obs:http:{minute}` for the last 130 minutes. Test-only. */
export function resetWindows(): void {
  tinker(
    [
      `$st = app(App\\Support\\Observability\\Store\\ObservabilityStore::class); $now = Carbon\\CarbonImmutable::now(); $keys = [];`,
      `for ($m = 0; $m <= 130; $m++) { $t = $now->subMinutes($m); $keys[] = App\\Support\\Observability\\Keys::httpWindow($t);`,
      `  foreach (App\\Domain\\Observability\\Health\\ComponentCatalog::providers() as $p) { $keys[] = App\\Support\\Observability\\Keys::providerWindow($p, $t); } }`,
      `$st->forget(...$keys); echo count($keys);`,
    ].join(' '),
  );
}

/** One `health:check` run (fresh `checked_at`) + `alerts:evaluate`, then drops the 15 s overview cache. */
export function healthCheckNow(): void {
  artisan('health:check');
  artisan('alerts:evaluate');
  forgetOverviewCache();
}

export function forgetOverviewCache(): void {
  tinker("foreach (['24h','7d','30d'] as $r) { Illuminate\\Support\\Facades\\Cache::forget('obs:overview:'.$r); } echo 'ok';");
}

/** Moves the latest `health:check` back by `seconds` (stale after 180 s, P9A-21). */
export function ageChecks(seconds: number): void {
  if (!Number.isInteger(seconds)) throw new Error('seconds');
  tinker(`app(App\\Support\\Observability\\Store\\ObservabilityStore::class)->put('obs:checked_at', (string) (time() - ${seconds})); echo 'ok';`);
  forgetOverviewCache();
}

/** Removes `obs:checked_at` (the "No health checks yet" state, 2154:11243). */
export function forgetChecks(): void {
  tinker("app(App\\Support\\Observability\\Store\\ObservabilityStore::class)->forget('obs:checked_at'); echo 'ok';");
  forgetOverviewCache();
}

/**
 * Seeds `n` resolved QA incidents through the service (numbers from the sequence, audit rows as in production),
 * opened by the e2e super admin. Used for "Load more" (page size 25).
 */
export function seedResolvedIncidents(n: number, label: string): void {
  if (!Number.isInteger(n) || n < 1 || n > 60 || !/^[A-Za-z0-9 -]+$/.test(label)) throw new Error('bad seed');
  tinker(
    [
      `$u = App\\Domain\\Identity\\Models\\User::where('email','e2e-superadmin@storeplix.com')->firstOrFail();`,
      `$s = app(App\\Domain\\Observability\\Incidents\\IncidentService::class);`,
      `for ($k = 1; $k <= ${n}; $k++) {`,
      `  $i = $s->open(['title' => 'QA9A ${label} '.$k, 'severity' => 'sev3', 'components' => ['email'], 'status' => 'investigating', 'body' => 'Seeded by the Phase 9a QA spec.'], $u);`,
      `  $s->resolve($i, $i->revision, Carbon\\CarbonImmutable::now(), 'unknown', 'Seeded and resolved by QA.', $u);`,
      `}`,
      `echo 'ok';`,
    ].join(' '),
  );
}

/** Deletes every incident whose title starts with QA9A (updates cascade) (audit rows stay: they are append-only). Test cleanup only. */
export function cleanupQaIncidents(): void {
  tinker(
    [
      `$c = App\\Domain\\Observability\\ObservabilityDb::connection();`,
      `$ids = $c->table('incidents')->where('title','like','QA9A%')->pluck('id')->all();`,
      `$c->table('incident_updates')->whereIn('incident_id',$ids)->delete();`,
      `$c->table('incidents')->whereIn('id',$ids)->delete();`,
      `echo count($ids);`,
    ].join(' '),
  );
}

export const OPEN_INCIDENT_BASE = {
  severity: 'sev2',
  components: ['pathao'],
  status: 'investigating',
  body: 'Pathao bookings time out for some shops (QA).',
} as const;

export async function openIncidentApi(s: AdminSession, title: string, extra: Record<string, unknown> = {}) {
  const r = await adminApi(s, 'POST', '/admin/incidents', { ...OPEN_INCIDENT_BASE, title, ...extra });
  expect(r.status, r.text).toBe(201);
  return r.json.data as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
}

/** Full-page screenshot under test-results/phase9a/{width}/{name}.png. */
export async function shot(page: Page, name: string): Promise<void> {
  const w = page.viewportSize()?.width ?? 0;
  await page.screenshot({ path: resolve(E2E_ROOT, `test-results/phase9a/${w}/${name}.png`), fullPage: true });
}
