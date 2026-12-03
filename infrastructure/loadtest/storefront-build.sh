#!/bin/sh
# Store Plix — one production build of the storefront for the `loadtest` profile (PHASE-9C-CONTRACT §5.3).
#
# Copies the workspace sources from the read-only repo mount (/src) into the `load_sf_build` volume (/build), installs
# the storefront's dependencies there from the lockfile and runs `next build` (never `next dev`). Nothing is written to
# the repository and the dev node_modules volumes are not used. Both `storefront-load-a` and `storefront-load-b` run
# `next start` from this one copy, so they share one build and one build id.
#
# Needs network access (npm registry for pnpm and the packages). Runs as root in node:24.22.3-alpine.
set -eu

say() { printf 'storefront-build: %s\n' "$*" >&2; }

src=/src
build=/build
app="${build}/src/apps/storefront"

[ -f "${src}/pnpm-lock.yaml" ] || { say "ERROR: ${src} is not the repository"; exit 1; }

say 'copying sources (no node_modules, .next, .git, API, tests or docs)'
find "$build" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
mkdir -p "${build}/src"
# Only what the storefront build needs: the workspace manifests, the storefront and the shared packages. The other
# workspace members get their package.json only, so the frozen lockfile still matches the workspace.
(
  cd "$src"
  for f in package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.json tsconfig.base.json; do
    [ -e "$f" ] && printf '%s\n' "$f"
  done
  for d in apps/merchant-dashboard apps/super-admin; do
    [ -f "$d/package.json" ] && printf '%s\n' "$d/package.json"
  done
  find apps/storefront packages \
    \( -name node_modules -o -name .next -o -name .turbo -o -name coverage -o -name 'test-results' \) -prune \
    -o -type f -print
) | (cd "$src" && tar -cf - -T -) | (cd "${build}/src" && tar -xf -)

cd "${build}/src"
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0 NEXT_TELEMETRY_DISABLED=1 CI=1
corepack enable
say "pnpm $(pnpm --version): install --frozen-lockfile for @storeplix/storefront and its workspace dependencies"
pnpm install --frozen-lockfile --store-dir /pnpm-store --filter '@storeplix/storefront...'

say 'next build (NODE_ENV=production)'
cd "$app"
NODE_ENV=production pnpm exec next build
# next start writes its runtime caches here; the run containers mount a private tmpfs on it (the build stays read-only).
mkdir -p .next/cache
say "build id: $(cat .next/BUILD_ID)"
