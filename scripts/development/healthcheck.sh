#!/bin/sh
set -eu

# The caller supplies the same deadline as Docker's healthcheck timeout. A
# stalled transfer closes its socket even if Docker has already ended the shell.
# Read the whole body: a status line alone does not prove a complete response.
status=$(curl --disable --silent --show-error --noproxy '*' --proto '=http' \
  --max-time "$2" --output /dev/null --write-out '%{http_code}' "$1") || exit 1

# curl's --fail accepts redirects; readiness requires a complete 2xx response.
case "$status" in
  2[0-9][0-9]) exit 0 ;;
  *) exit 1 ;;
esac
