#!/bin/bash
# Copyright (c) 2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

set -eou pipefail

check() {
  # Ignore proxy variables when checking the local participant.
  wget -Y off -q --tries=1 --timeout=5 -O /dev/null "http://127.0.0.1:$1/health/ready"
}

check "3${CANTON_HTTP_HEALTHCHECK_PORT_SUFFIX}"
check "4${CANTON_HTTP_HEALTHCHECK_PORT_SUFFIX}"
