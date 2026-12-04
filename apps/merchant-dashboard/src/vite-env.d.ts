/// <reference types="vite/client" />
interface ImportMetaEnv {
  /** Unset = same-origin (Phase 4.7). */
  readonly VITE_API_URL?: string;
  /** Dev server only: where the Vite proxy sends /api and /sanctum. */
  readonly VITE_API_PROXY_TARGET?: string;
  /** Phase 8.1: Store Plix admin app (impersonation ended screen). Default http://localhost:5184. */
  readonly VITE_ADMIN_APP_URL?: string;
  /** Phase 8.1: "Contact Store Plix support" link on the suspended screen. */
  readonly VITE_SUPPORT_URL?: string;
  /** Phase 8.4 (Q134): public API reference; the docs links are hidden when unset. */
  readonly VITE_DEVELOPER_DOCS_URL?: string;
  /** Phase 9a (§3.4): Sentry-compatible DSN; empty = Sentry off and its chunk never loaded. */
  readonly VITE_SENTRY_DSN?: string;
  /** Phase 9a: Sentry environment (default: the Vite mode). */
  readonly VITE_SENTRY_ENVIRONMENT?: string;
  /** Phase 9a: release = git SHA of the build. */
  readonly VITE_APP_RELEASE?: string;
}
interface ImportMeta {
  readonly env: ImportMetaEnv;
}

/** PHASE-9D §2.2: theme config validators compiled by ajv at build time (vite.config.ts `themeValidators`). */
declare module 'virtual:theme-validators' {
  import type { ValidateFunction } from 'ajv/dist/2020';
  const validators: Readonly<Record<string, ValidateFunction>>;
  export default validators;
}
