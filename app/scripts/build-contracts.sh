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

shopt -s nullglob
dex_dars=(.daml/dist/*.dar)
token_dars=(dars/*.dar)
if [[ ${#dex_dars[@]} -ne 1 || ${#token_dars[@]} -ne 1 ]]; then
  printf 'Expected one freshly built DEX DAR and one vendored token DAR.\n' >&2
  exit 1
fi

mkdir -p "$app_dir/build/dars"
manifests=()
for dar in "${dex_dars[@]}" "${token_dars[@]}"; do
  target="$app_dir/build/dars/$(basename "$dar")"
  install -m 0644 "$dar" "$target"
  manifest="${dar%.dar}.json"
  dpm damlc inspect-dar "$dar" --json > "$manifest"
  install -m 0644 "$manifest" "${target%.dar}.json"
  manifests+=("$manifest")
done

node "$app_dir/scripts/generate-package-ids.js" .daml/package-database/metadata.json "${manifests[@]}"
