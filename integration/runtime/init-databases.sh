#!/usr/bin/env bash
# Runs once inside this invocation's marked LocalNet PostgreSQL container.
set -euo pipefail
[[ $# -eq 1 && "$1" =~ ^[1-9][0-9]*$ ]] || {
  printf 'Expected the number of integration files.\n' >&2; exit 2;
}
case_count=$1
[[ "${DEX_INTEGRATION_PROJECT:-}" =~ ^dex-integration-[0-9]+-[0-9]+$ ]] || {
  printf 'Refusing database initialization outside an integration project.\n' >&2; exit 2;
}
[[ "${POSTGRES_USER:-}" == cnadmin && "${POSTGRES_DB:-}" == postgres ]] || {
  printf 'Expected the integration LocalNet PostgreSQL service.\n' >&2; exit 2;
}
# Input executes separate statements with autocommit: CREATE DATABASE cannot
# run inside a transaction. Unexpected existing roles or databases fail explicitly.
{
  printf "CREATE ROLE dex LOGIN PASSWORD 'dex-local' NOSUPERUSER NOCREATEDB NOCREATEROLE;\n"
  for ((case_id=1; case_id<=case_count; case_id++)); do
    printf 'CREATE DATABASE "dex_integration_%s" OWNER dex;\n' "$case_id"
  done
} | psql -X --set ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres
printf 'Created %s case databases owned by dex before Canton startup.\n' "$case_count"
