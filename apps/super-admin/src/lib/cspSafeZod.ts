import { config } from 'zod';

/**
 * PHASE-9D §2.2: the SPA policy is `script-src 'self'` (no `'unsafe-eval'`). Zod 4 compiles object parsers with
 * `new Function` and, to find out whether it may, probes `Function('')` when an object schema is created. Under the
 * policy that probe is blocked and reported as a violation (plus a CSP report per page load). `jitless` turns the JIT
 * off so the probe never runs; parsing behaviour is identical.
 *
 * This module must be the first import of `main.tsx`: ES modules evaluate in import order, and schemas created at
 * module top level (anywhere in the graph) read the setting when they are built.
 */
config({ jitless: true });
