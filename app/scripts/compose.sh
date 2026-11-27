#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
export MODULES_DIR="$PWD/docker/modules"
export LOCALNET_DIR="$MODULES_DIR/localnet"

env_files=(--env-file .env.example)
if [[ -f .env ]]; then env_files+=(--env-file .env); fi
if [[ -f .env.local ]]; then env_files+=(--env-file .env.local); fi

exec docker compose --project-directory . "${env_files[@]}" \
  --env-file docker/modules/localnet/compose.env \
  --env-file docker/modules/localnet/env/common.env \
  --env-file docker/modules/keycloak/compose.env \
  -f docker/modules/localnet/compose.yaml -f docker/modules/localnet/resource-constraints.yaml \
  -f docker/modules/keycloak/compose.yaml -f docker/modules/keycloak/resource-constraints.yaml \
  -f docker/modules/stack/compose.yaml -f docker/modules/stack/demo.yaml "$@"
