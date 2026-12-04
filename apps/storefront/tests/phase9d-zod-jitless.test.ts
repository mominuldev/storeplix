import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// PHASE-9D P9DA-QA-1: Zod's JIT probe `new Function('')` is an eval the storefront CSP blocks and reports.
const ROOT = join(__dirname, '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

describe('zod is CSP-safe in the storefront', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('imports zod only through lib/zod.ts', () => {
    const offenders = ['app', 'components', 'lib', 'themes']
      .flatMap((d) => sourceFiles(join(ROOT, d)))
      .filter((f) => !f.endsWith(join('lib', 'zod.ts')))
      .filter((f) => /from\s+['"]zod['"]/.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('builds and parses object schemas without calling Function', async () => {
    const original = globalThis.Function;
    const calls: unknown[][] = [];
    globalThis.Function = new Proxy(original, {
      apply(target, thisArg, args) {
        calls.push(args);
        return Reflect.apply(target, thisArg, args);
      },
      construct(target, args) {
        calls.push(args);
        return Reflect.construct(target, args);
      },
    });
    try {
      const { z } = await import('../lib/zod');
      await import('../lib/checkout-form');
      await import('../lib/editor-bridge');
      const schema = z.object({ name: z.string(), qty: z.number().int() });
      expect(schema.parse({ name: 'a', qty: 1 })).toEqual({ name: 'a', qty: 1 });
    } finally {
      globalThis.Function = original;
    }
    expect(calls).toEqual([]);
  });
});
