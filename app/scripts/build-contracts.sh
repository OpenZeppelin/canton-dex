#!/usr/bin/env bash
# Build contracts in a temporary directory.
set -euo pipefail

app_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

tar -C "$app_dir/contracts" --exclude=.daml -cf - . | tar -C "$work" -xf -
cd "$work"
DAML_PACKAGE=. dpm install package
DAML_PACKAGE=. dpm build
DAML_PACKAGE=demo/faucet dpm build

# Copies DARs and their manifests into a directory under app/build.
publish() {
  local out="$app_dir/build/$1"
  shift
  mkdir -p "$out"
  for dar in "$@"; do
    local target
    target="$out/$(basename "$dar")"
    install -m 0644 "$dar" "$target"
    dpm damlc inspect-dar "$dar" --json > "${target%.dar}.json"
  done
}

publish dars .daml/dist/*.dar dars/*.dar
# Demo packages stay out of build/dars, so deploying that directory never uploads them.
publish demo-dars demo/faucet/.daml/dist/*.dar
