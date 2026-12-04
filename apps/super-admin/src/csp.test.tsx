import type { ReactElement, ReactNode } from 'react';
import { createRoutesFromChildren, type RouteObject } from 'react-router';
import { describe, expect, it } from 'vitest';
import { globalConfig } from 'zod/v4/core';
import indexHtml from '../index.html?raw';
import { AppRoutes } from './App';
import { ADMIN_CSP_ROUTE_TEMPLATES, CSP_OTHER_PAGE, cspPageTemplate } from './lib/cspRouteTemplates';

// PHASE-9D §2.2 / §8 (ADMIN Vitest): the admin SPA runs under `script-src 'self'` with no `'unsafe-eval'` and
// `frame-src 'none'`; CSP reports are grouped by the page templates of §2.5 / P9D-5.

/** Every app source file except tests and test helpers, as text. */
const sources = import.meta.glob<string>(['/src/**/*.{ts,tsx}', '!/src/**/*.test.{ts,tsx}', '!/src/test/**'], {
  query: '?raw',
  import: 'default',
  eager: true,
});

/** Router paths of `AppRoutes`, nested paths joined, the `*` page left out. */
function routerPaths(): string[] {
  const flat = (routes: RouteObject[], parent: string): string[] =>
    routes.flatMap((r) => {
      const own = r.path === undefined ? parent : r.path.startsWith('/') ? r.path : `${parent.replace(/\/$/, '')}/${r.path}`;
      const here = r.index ? [parent || '/'] : r.path !== undefined ? [own] : [];
      return [...here, ...flat(r.children ?? [], own)];
    });
  const tree = AppRoutes() as ReactElement<{ children: ReactNode }>;
  return [...new Set(flat(createRoutesFromChildren(tree.props.children), ''))].filter((p) => p !== '/*');
}

describe('CSP compliance (static, PHASE-9D §2.2)', () => {
  it('index.html has no inline script, inline handler or javascript: URL', () => {
    const scripts = [...indexHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(scripts.length).toBeGreaterThan(0);
    for (const [, attrs, body] of scripts) {
      expect(attrs).toMatch(/\bsrc=/);
      expect(body!.trim()).toBe('');
    }
    expect(indexHtml).not.toMatch(/\son[a-z]+\s*=/i);
    expect(indexHtml).not.toMatch(/javascript:/i);
  });

  it('app code has no eval, Function constructor, string timers, javascript: URLs, raw HTML injection or frames', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(30);
    const offenders: string[] = [];
    for (const [file, text] of Object.entries(sources)) {
      const checks: Array<[string, RegExp]> = [
        ['eval', /(^|[^\w.])eval\s*\(/],
        ['Function constructor', /(^|[^\w.'"`])Function\s*\(/],
        ['string timer', /\bset(Timeout|Interval)\s*\(\s*['"`]/],
        ['javascript: URL', /javascript:/i],
        ['dangerouslySetInnerHTML', /dangerouslySetInnerHTML/],
        ['innerHTML / outerHTML / insertAdjacentHTML / document.write', /\.(inner|outer)HTML\s*=|insertAdjacentHTML|document\.write/],
        // The admin policy has `frame-src 'none'`: no screen embeds a storefront or any other page.
        ['iframe / frame / embed / object', /<(iframe|frame|embed|object)\s|createElement\(\s*['"](iframe|frame|embed|object)['"]/i],
      ];
      for (const [label, re] of checks) if (re.test(text)) offenders.push(`${file}: ${label}`);
    }
    expect(offenders).toEqual([]);
  });

  it('main.tsx switches Zod JIT off before anything else is imported', async () => {
    const main = sources['/src/main.tsx']!;
    expect(main.match(/^import\s.*$/m)?.[0]).toBe("import './lib/cspSafeZod';");
    await import('./lib/cspSafeZod');
    expect(globalConfig.jitless).toBe(true);
  });
});

describe('CSP report page templates (PHASE-9D §2.5, P9D-5)', () => {
  it('lists exactly the router’s routes', () => {
    expect([...ADMIN_CSP_ROUTE_TEMPLATES].sort()).toEqual(routerPaths().sort());
    expect(new Set(ADMIN_CSP_ROUTE_TEMPLATES).size).toBe(ADMIN_CSP_ROUTE_TEMPLATES.length);
  });

  it('maps every template to itself', () => {
    for (const t of ADMIN_CSP_ROUTE_TEMPLATES) expect(cspPageTemplate(t.replace(/:[A-Za-z]+/g, 'x1'))).toBe(t);
  });

  it.each([
    ['/merchants/01JD7K2M3N4P5Q6R7S8T9V0W1X', '/merchants/:id'],
    ['/help-articles/new', '/help-articles/new'],
    ['/help-articles/01JD7K2M3N4P5Q6R7S8T9V0W1X', '/help-articles/:id'],
    ['/integration-health/incidents/01JD7K2M3N4P5Q6R7S8T9V0W1X?tab=timeline', '/integration-health/incidents/:id'],
    ['/accept-invite?token=s3cr3t#x', '/accept-invite'],
    ['https://admin.storeplix.com/support/01JD7K2M3N4P5Q6R7S8T9V0W1X/', '/support/:id'],
    ['/audit-log?actor=sadia%40storeplix.com', '/audit-log'],
    ['/', '/'],
    ['/merchants/1/2', CSP_OTHER_PAGE],
    ['/s3cr3t', CSP_OTHER_PAGE],
  ])('%s → %s', (input, template) => {
    expect(cspPageTemplate(input)).toBe(template);
  });
});
