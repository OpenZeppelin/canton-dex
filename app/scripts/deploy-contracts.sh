#!/usr/bin/env bash
set -eu

directory=${1:?Usage: deploy-contracts.sh DAR_DIRECTORY}
: "${DEX_LEDGER_API_URL:?Set the Ledger API URL}" "${LEDGER_ACCESS_TOKEN:?Set the Ledger API access token}"

shopt -s dotglob
uploaded=false
for dar in "$directory"/*.dar; do
  [[ -f "$dar" ]] || continue
  echo "Uploading $dar"
  status=$(curl --silent --show-error --output /dev/stderr --write-out '%{http_code}' \
    --oauth2-bearer "$LEDGER_ACCESS_TOKEN" -H 'Content-Type: application/octet-stream' \
    --data-binary "@$dar" "${DEX_LEDGER_API_URL%/}/v2/packages")
  if [[ $status != 2?? ]]; then
    echo "Failed to upload $dar (HTTP $status)" >&2
    exit 1
  fi
  uploaded=true
done

if [[ $uploaded == false ]]; then
  echo "No DAR files found in $directory" >&2
  exit 1
fi
