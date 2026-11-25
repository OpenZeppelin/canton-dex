#!/usr/bin/env bash
# Run Daml Script tests against the previously built contracts.
set -euo pipefail

app_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

tar -C "$app_dir/contracts" --exclude=.daml -cf - . | tar -C "$work" -xf -
mkdir -p "$work/.daml/dist" "$work/onboarding/.daml/dist"
install -m 0644 "$app_dir"/build/dars/canton-dex-ri-*.dar "$work/.daml/dist/"
install -m 0644 "$app_dir"/build/dars/canton-dex-onboarding-*.dar "$work/onboarding/.daml/dist/"
cd "$work"
DAML_PACKAGE=tests dpm test
