#!/bin/sh
set -eu

node /tools/prepare.mjs backend --project /app --seed-cache /prepared/backend
exec "$@"
