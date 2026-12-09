import { config, z } from 'zod';

/**
 * PHASE-9D §2.1 (P9DA-QA-1): the storefront policy has no `'unsafe-eval'`. Zod 4 compiles object parsers with
 * `new Function` and probes `Function('')` the first time an object schema is created; under the policy that probe is
 * blocked and reported (one CSP report per hard load of /cart, /checkout and the editor preview).
 * `jitless` turns the JIT off so the probe never runs; parsing behaviour is identical.
 *
 * Every module imports `z` from here, never from `'zod'` (lint rule + `tests/phase9d-zod-jitless.test.ts`), so the
 * setting is applied before any schema in the module graph is built, whatever order the bundler evaluates chunks in.
 */
config({ jitless: true });

export { z };
