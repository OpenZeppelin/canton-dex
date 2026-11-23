#!/usr/bin/env bash
set -euo pipefail

"$(dirname "$0")/compose.sh" exec -T canton sh -eu -c \
  'wget -Y off -q --tries=1 --timeout=5 -O- "http://127.0.0.1:3${CANTON_HTTP_HEALTHCHECK_PORT_SUFFIX}/health/ready"' \
  | grep -Fx 'connected-synchronizer : Ok()'
