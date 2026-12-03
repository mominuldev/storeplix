#!/bin/sh
# Store Plix — run one production storefront of the `loadtest` profile from the shared build (PHASE-9C-CONTRACT §5.3).
# Usage: storefront-start.sh <port>. The build volume is mounted read-only; .next/cache is a private tmpfs per replica,
# so the only cache the replicas share is redis-cache (STOREFRONT_CACHE_REDIS_URL).
set -eu
port="${1:?port}"
app=/build/src/apps/storefront
[ -f "${app}/.next/BUILD_ID" ] || { echo 'storefront-start: no build: run storefront-load-build first' >&2; exit 1; }
echo "storefront-start: build id $(cat "${app}/.next/BUILD_ID") on :${port}" >&2
cd "$app"
export NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
exec ./node_modules/.bin/next start -H 0.0.0.0 -p "$port"
