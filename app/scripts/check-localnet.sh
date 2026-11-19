#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
trap 'if (( $? != 0 )); then make docker-logs >&2 || true; fi' EXIT

make docker-run DOCKER_RUN_FLAGS="--wait --wait-timeout 600"
services=$(./scripts/compose.sh ps --format json)
endpoint() {
  jq -ser --arg service "$1" '
    flatten[] | select(.Service == $service) | .Publishers[]
    | select(.PublishedPort > 0) | "http://\(.URL):\(.PublishedPort)"
  ' <<< "$services"
}

keycloak=$(endpoint nginx-keycloak)
ledger=$(endpoint canton)
secret=$(jq -er '.clients[] | select(.clientId == "app-provider-validator").secret' docker/modules/keycloak/conf/data/AppProvider-realm.json)
token=$(curl -fsS --user "app-provider-validator:$secret" -d grant_type=client_credentials \
  "$keycloak/realms/AppProvider/protocol/openid-connect/token" | jq -er .access_token)
curl -fsS --oauth2-bearer "$token" "$ledger/v2/state/connected-synchronizers" \
  | jq -e 'any(.connectedSynchronizers[]; .synchronizerId | startswith("global-domain::"))'

for dar in build/dars/*.dar; do
  curl --fail-with-body -sS --oauth2-bearer "$token" -H 'Content-Type: application/octet-stream' \
    --data-binary "@$dar" "$ledger/v2/packages"
done

backend=$(endpoint backend)
frontend=$(endpoint frontend)
[[ $(curl -sS -o /dev/null -w '%{http_code}' "$backend/") == 404 ]]
curl -fsS "$frontend/" -o /dev/null
curl -fsS "$frontend/src/assets/venue-mark.svg" | cmp - frontend/src/assets/venue-mark.svg
