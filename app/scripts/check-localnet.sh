#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
env_files=(--env-file .env.example)
if [[ -f .env ]]; then env_files+=(--env-file .env); fi
if [[ -f .env.local ]]; then env_files+=(--env-file .env.local); fi

docker compose "${env_files[@]}" exec -T canton sh -eu -c \
  'wget -Y off -q --tries=1 --timeout=5 -O- "http://127.0.0.1:3${CANTON_HTTP_HEALTHCHECK_PORT_SUFFIX}/health/ready"' \
  | grep -Fx 'connected-synchronizer : Ok()'
