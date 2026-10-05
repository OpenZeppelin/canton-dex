#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
if [[ $# -lt 1 || $# -gt 3 ]]; then
  printf 'Usage: %s propose SUCCESSOR_PARTY | accept | reject | withdraw | approve-access POOL_CID TRADER_PARTY\n' "$0" >&2
  exit 2
fi
make --no-print-directory prepare-localnet
docker compose -f docker/compose.dev.yaml run --rm --no-deps backend node dist/cli/change-operator.js "$@"
