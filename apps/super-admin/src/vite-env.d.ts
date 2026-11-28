/// <reference types="vite/client" />
interface ImportMetaEnv {
  /** Unset = same-origin (Phase 4.7). */
  readonly VITE_API_URL?: string;
  /** Dev server only: where the Vite proxy sends /api and /sanctum. */
  readonly VITE_API_PROXY_TARGET?: string;
  /** PHASE-9A §3.4: Sentry-compatible DSN; empty = Sentry not loaded at all. */
  readonly VITE_SENTRY_DSN?: string;
  readonly VITE_SENTRY_ENVIRONMENT?: string;
  /** Git SHA of the build (Sentry `release`). */
  readonly VITE_APP_RELEASE?: string;
}
interface ImportMeta {
  readonly env: ImportMetaEnv;
}
