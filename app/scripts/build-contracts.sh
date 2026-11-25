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
DAML_PACKAGE=onboarding dpm build

mkdir -p "$app_dir/build/dars"
for dar in .daml/dist/*.dar onboarding/.daml/dist/*.dar dars/*.dar; do
  target="$app_dir/build/dars/$(basename "$dar")"
  install -m 0644 "$dar" "$target"
  dpm damlc inspect-dar "$dar" --json > "${target%.dar}.json"
done
