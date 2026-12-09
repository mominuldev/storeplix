/// <reference types="vitest/config" />
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import modernCommerceSchema from '@storeplix/themes/modern-commerce/schema.v1.json' with { type: 'json' };

/** Theme code → JSON Schema (draft 2020-12), the same files Laravel validates with (contract P3-5). */
const THEME_SCHEMAS: Record<string, object> = { 'modern-commerce': modernCommerceSchema };

const VALIDATORS_ID = 'virtual:theme-validators';
const RESOLVED_VALIDATORS_ID = `\0${VALIDATORS_ID}`;

/**
 * PHASE-9D §2.2 (`script-src 'self'`, no `'unsafe-eval'`): ajv compiles a schema into code with `new Function`, which the
 * SPA policy blocks. This plugin runs ajv at build (and test) time instead and serves the compiled validators as
 * plain ES module code (`ajv/dist/standalone`), so the browser never evaluates a string. Only the small ajv runtime
 * helpers (`equal`, `ucs2length`) ship to the editor chunk.
 */
function themeValidators(): Plugin {
  return {
    name: 'storeplix:theme-validators',
    resolveId(id) {
      return id === VALIDATORS_ID ? RESOLVED_VALIDATORS_ID : null;
    },
    async load(id) {
      if (id !== RESOLVED_VALIDATORS_ID) return null;
      const { default: Ajv2020 } = await import('ajv/dist/2020');
      const { default: standaloneCode } = await import('ajv/dist/standalone');
      const ajv = new Ajv2020({
        allErrors: true,
        strict: false,
        allowUnionTypes: true,
        strictTypes: false,
        code: { source: true, esm: true },
        schemas: THEME_SCHEMAS,
      });
      // RegExp formats are inlined into the generated code (no runtime format registry needed).
      ajv.addFormat('date-time', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/);
      const exportName = (code: string) => `theme_${code.replace(/\W/g, '_')}`;
      const codes = Object.keys(THEME_SCHEMAS);
      const refs = Object.fromEntries(codes.map((code) => [exportName(code), code]));
      // ajv emits `require()` for its runtime helpers even in ESM mode; turn them into imports.
      const imports: string[] = [];
      const body = standaloneCode(ajv, refs).replace(/const (\w+) = require\("([^"]+)"\)\.default;/g, (_m, name: string, spec: string) => {
        imports.push(`import * as __rt_${name} from ${JSON.stringify(spec)};`);
        return `const ${name} = __ajvDefault(__rt_${name});`;
      });
      if (/\brequire\(/.test(body)) this.error('theme-validators: unexpected require() left in the ajv standalone code');
      const helper = 'function __ajvDefault(m) { let v = m; for (let i = 0; i < 3 && typeof v !== "function" && v && "default" in v; i++) v = v.default; return v; }';
      const table = `export default { ${codes.map((code) => `${JSON.stringify(code)}: ${exportName(code)}`).join(', ')} };`;
      return [...imports, helper, body, table].join('\n');
    },
  };
}

// Phase 4.7 (contract §7.1): same-origin API. /api and /sanctum are proxied to Laravel so the session and XSRF-TOKEN
// cookies are host-only for localhost. Host is kept (changeOrigin: false) so Sanctum sees the SPA as a stateful origin.
export default defineConfig(({ mode }) => {
  const target = loadEnv(mode, process.cwd(), 'VITE_').VITE_API_PROXY_TARGET || 'http://localhost:8010';
  const proxy = { target, changeOrigin: false, xfwd: true };
  return {
    plugins: [react(), tailwindcss(), themeValidators()],
    server: { port: 5183, strictPort: true, proxy: { '/api': proxy, '/sanctum': proxy } },
    test: {
      environment: 'jsdom',
      setupFiles: ['./src/test/setup.ts'],
      css: false,
    },
  };
});
