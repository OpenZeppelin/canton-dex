#!/bin/sh
set -eu

frontend_root="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
cd "$frontend_root"

mode=dependencies
case "${1:-}" in
  '') ;;
  --seed) mode=dependencies-seed ;;
  *) printf 'Unknown frontend preparation mode: %s\n' "$1" >&2; exit 1 ;;
esac

# The SDK is consumed as source, but keep its tools for `npm test` in /app/client.
# Scope the flag to installation, including a possible linked-package lifecycle.
DEX_CLIENT_SKIP_PREPARE=1 node /tools/prepare.mjs "$mode" \
  --project "$frontend_root/../client" --label client --seed-cache /prepared/client \
  --env DEX_CLIENT_SKIP_PREPARE \
  --input scripts/prepare.mjs \
  --probe node_modules/.bin/tsc --probe node_modules/.bin/vitest
DEX_CLIENT_SKIP_PREPARE=1 node /tools/prepare.mjs "$mode" \
  --project "$frontend_root" --label frontend --seed-cache /prepared/frontend \
  --env DEX_CLIENT_SKIP_PREPARE \
  --input ../client/package.json --input ../client/package-lock.json \
  --input ../client/scripts/prepare.mjs \
  --probe node_modules/.bin/vite --probe node_modules/.bin/vitest \
  --probe node_modules/@canton-dex/client/package.json

if [ "$mode" = dependencies-seed ]; then exit 0; fi
exec npm run dev:keycloak -- --host 0.0.0.0
