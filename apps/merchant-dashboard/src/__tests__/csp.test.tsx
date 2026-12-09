import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { createRoutesFromChildren, Routes, type RouteObject } from 'react-router';
import { describe, expect, it } from 'vitest';
import { globalConfig } from 'zod/v4/core';
import indexHtml from '../../index.html?raw';
import { AppRoutes } from '../App';
import { CSP_OTHER_PAGE, cspPageTemplate, MERCHANT_CSP_ROUTE_TEMPLATES } from '../lib/cspRouteTemplates';

// PHASE-9D §2.2 / §8 (WEB Vitest): the merchant SPA runs under `script-src 'self'` with no `'unsafe-eval'`, and CSP
// reports are grouped by the page templates of §2.5 / P9D-5.

/** Every app source file except tests and test helpers, as text. */
const sources = import.meta.glob<string>(['/src/**/*.{ts,tsx}', '!/src/**/*.test.{ts,tsx}', '!/src/__tests__/**', '!/src/test/**'], {
  query: '?raw',
  import: 'default',
  eager: true,
});

/** Router paths of `AppRoutes`, nested paths joined, optional segments expanded, the `*` page left out. */
function routerPaths(): string[] {
  const flat = (routes: RouteObject[], parent: string): string[] =>
    routes.flatMap((r) => {
      const own = r.path === undefined ? parent : r.path.startsWith('/') ? r.path : `${parent.replace(/\/$/, '')}/${r.path}`;
      const here = r.index ? [parent || '/'] : r.path !== undefined ? [own] : [];
      return [...here, ...flat(r.children ?? [], own)];
    });
  const tree = AppRoutes() as ReactElement<{ children: ReactNode }>;
  const routes = ([tree.props.children].flat(3) as ReactNode[]).find((k) => isValidElement(k) && k.type === Routes) as ReactElement<{ children: ReactNode }>;
  const paths = flat(createRoutesFromChildren(routes.props.children), '');
  return [
    ...new Set(
      paths
        .filter((p) => p !== '/*')
        .flatMap((p) => (p.endsWith('?') ? [p.replace(/\/:[^/]+\?$/, ''), p.slice(0, -1)] : [p])),
    ),
  ];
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

  it('app code has no eval, Function constructor, string timers, javascript: URLs or raw HTML injection', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(50);
    const offenders: string[] = [];
    for (const [file, text] of Object.entries(sources)) {
      // A local state setter may be called `setInterval` (PlanPage: billing interval); only the global timer counts.
      const timerShadowed = /\[\s*\w+\s*,\s*set(Timeout|Interval)\s*\]/.test(text);
      const checks: Array<[string, RegExp]> = [
        ['eval', /(^|[^\w.])eval\s*\(/],
        ['Function constructor', /(^|[^\w.'"`])Function\s*\(/],
        ['string timer', timerShadowed ? /(window|globalThis)\.set(Timeout|Interval)\s*\(\s*['"`]/ : /\bset(Timeout|Interval)\s*\(\s*['"`]/],
        ['javascript: URL', /javascript:/i],
        ['dangerouslySetInnerHTML', /dangerouslySetInnerHTML/],
        ['innerHTML / outerHTML / insertAdjacentHTML / document.write', /\.(inner|outer)HTML\s*=|insertAdjacentHTML|document\.write/],
        // ajv compiles with `new Function`: only its types may be imported; validators come from `virtual:theme-validators`.
        ['runtime ajv import', /^import\s+(?!type\b)[^;]*from\s+['"]ajv(\/[^'"]*)?['"]/m],
      ];
      for (const [label, re] of checks) if (re.test(text)) offenders.push(`${file}: ${label}`);
    }
    expect(offenders).toEqual([]);
  });

  it('main.tsx switches Zod JIT off before anything else is imported', async () => {
    const main = sources['/src/main.tsx']!;
    expect(main.match(/^import\s.*$/m)?.[0]).toBe("import './lib/cspSafeZod';");
    await import('../lib/cspSafeZod');
    expect(globalConfig.jitless).toBe(true);
  });
});

describe('CSP report page templates (PHASE-9D §2.5, P9D-5)', () => {
  it('lists exactly the router’s routes', () => {
    expect([...MERCHANT_CSP_ROUTE_TEMPLATES].sort()).toEqual(routerPaths().sort());
    expect(new Set(MERCHANT_CSP_ROUTE_TEMPLATES).size).toBe(MERCHANT_CSP_ROUTE_TEMPLATES.length);
  });

  it('maps every template to itself', () => {
    for (const t of MERCHANT_CSP_ROUTE_TEMPLATES) expect(cspPageTemplate(t.replace(/:[A-Za-z]+/g, 'x1'))).toBe(t);
  });

  it.each([
    ['/orders/01JD7K2M3N4P5Q6R7S8T9V0W1X', '/orders/:orderId'],
    ['/orders/new', '/orders/new'],
    ['/orders/01JD7K2M3N4P5Q6R7S8T9V0W1X/edit', '/orders/:orderId/edit'],
    ['/orders/fraud-guard/log', '/orders/fraud-guard/log'],
    ['/s/Ab3dE9?utm=sms#x', '/s/:code'],
    ['/reset-password?token=s3cr3t-reset-token&email=rahim%40shop.com', '/reset-password'],
    ['/impersonate#ticket=s3cr3t', '/impersonate'],
    ['/invite?token=s3cr3t', '/invite'],
    ['/integrations/ga4', '/integrations/ga4'],
    ['/integrations/bkash', '/integrations/:provider'],
    ['/returns', '/returns'],
    ['/returns/01JD7K2M3N4P5Q6R7S8T9V0W1X', '/returns/:returnId'],
    ['/help/articles/how-to-connect-bkash', '/help/articles/:slug'],
    ['/products/01JD7K2M3N4P5Q6R7S8T9V0W1X/', '/products/:productId'],
    ['https://app.storeplix.com/pos/01JD7K2M3N4P5Q6R7S8T9V0W1X/close?x=1', '/pos/:sessionId/close'],
    ['/', '/'],
    ['/nope', CSP_OTHER_PAGE],
    ['/orders/1/2/3', CSP_OTHER_PAGE],
    ['/settings/rahim@shop.com', CSP_OTHER_PAGE],
    ['', '/'],
  ])('%s → %s', (input, template) => {
    expect(cspPageTemplate(input)).toBe(template);
  });

  it('never echoes an id, code or token', () => {
    const secrets = ['01JD7K2M3N4P5Q6R7S8T9V0W1X', 's3cr3t', 'Ab3dE9', 'rahim'];
    const inputs = [
      '/orders/01JD7K2M3N4P5Q6R7S8T9V0W1X',
      '/s/Ab3dE9',
      '/reset-password?token=s3cr3t',
      '/customers/rahim',
      '/s3cr3t',
      '/staff/roles/s3cr3t',
      '/online-store/pages/s3cr3t',
    ];
    for (const input of inputs) for (const s of secrets) expect(cspPageTemplate(input)).not.toContain(s);
  });
});
