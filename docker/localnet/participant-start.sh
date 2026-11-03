#!/usr/bin/env bash
set -euo pipefail
rm -f /tmp/participant-ready
validate_integer() {
  local name=$1 maximum=$2 value=${!1}
  [[ "$value" =~ ^[0-9]+$ ]] || { printf 'Invalid integer: %s\n' "$name" >&2; exit 2; }
  value="${value#"${value%%[!0]*}"}"
  value=${value:-0}
  if [[ ${#value} -gt ${#maximum} || ( ${#value} -eq ${#maximum} && "$value" > "$maximum" ) ]]; then
    printf '%s exceeds %s.\n' "$name" "$maximum" >&2
    exit 2
  fi
}
validate_integer LOCALNET_APPLICATION_MAX_SELF_ALLOCATED_PARTIES 2147483647
validate_integer LOCALNET_APPLICATION_TRAFFIC_ALLOWANCE_BYTES 9223372036854775807
