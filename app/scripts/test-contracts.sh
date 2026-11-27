#!/usr/bin/env bash
# Run the DEX and faucet Daml Script tests against the previously built contracts.
set -euo pipefail

app_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

tar -C "$app_dir/contracts" --exclude=.daml -cf - . | tar -C "$work" -xf -
mkdir -p "$work/.daml/dist" "$work/faucet/.daml/dist"
install -m 0644 "$app_dir"/build/dars/canton-dex-ri-*.dar "$work/.daml/dist/"
install -m 0644 "$app_dir"/build/dars/canton-dex-test-faucet-*.dar "$work/faucet/.daml/dist/"
cd "$work"
DAML_PACKAGE=tests dpm test
DAML_PACKAGE=faucet/tests dpm test
