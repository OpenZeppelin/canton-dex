#!/usr/bin/env bash
# Run the DEX and faucet Daml Script tests against the previously built contracts.
set -euo pipefail

app_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

tar -C "$app_dir/contracts" --exclude=.daml -cf - . | tar -C "$work" -xf -
mkdir -p "$work/.daml/dist"
install -m 0644 "$app_dir"/build/dars/canton-dex-ri-*.dar "$work/.daml/dist/"
cd "$work"
dpm install package
DAML_PACKAGE=tests dpm test
# The demo faucet is not among the deployable DARs, so its tests build it from source.
DAML_PACKAGE=demo/faucet dpm build
DAML_PACKAGE=demo/faucet/tests dpm test
