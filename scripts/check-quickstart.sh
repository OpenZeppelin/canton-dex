#!/usr/bin/env bash
# Compare the files mounted by Compose with the pinned official Git objects.
set -euo pipefail
if (( $# > 1 )); then
  echo "Usage: $0 [upstream-checkout]" >&2
  exit 2
fi
commit=d643939cd3a5f357318f0d28bcdc31c4d0cc0dc8
root=$(cd "$(dirname "$0")/.." && pwd)
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

upstream=${1:-"$scratch/upstream.git"}
if (( $# == 0 )); then
  git init --quiet --bare "$upstream"
  git -C "$upstream" fetch --quiet --depth=1 https://github.com/digital-asset/cn-quickstart.git "$commit"
fi

mkdir "$scratch/expected"
git -C "$upstream" -c tar.umask=0022 archive "$commit" LICENSE terms.md quickstart/.env \
  quickstart/docker/modules/localnet quickstart/docker/modules/keycloak |
  tar -xpf - -C "$scratch/expected"
git -c core.fileMode=true diff --no-index --exit-code -- "$scratch/expected" "$root/docker/vendor/cn-quickstart"
