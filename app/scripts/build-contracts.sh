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
published_ids=()
for dar in "${dex_dars[@]}" "${token_dars[@]}" dars/registries/*.dar; do
  manifest="${dar%.dar}.json"
  dpm damlc inspect-dar "$dar" --json > "$manifest"
  package_id=$(node -p 'require(process.argv[1]).main_package_id' "$PWD/$manifest")
  if [[ $dar == dars/registries/* ]]; then
    # Two DARs with different filenames can contain the same main package.
    for id in "${published_ids[@]}"; do
      if [[ $id == "$package_id" ]]; then continue 2; fi
    done
    name="registry-$package_id"
  else
    name=$(basename "$dar" .dar)
    manifests+=("$manifest")
  fi
  published_ids+=("$package_id")
  install -m 0644 "$dar" "$app_dir/build/dars/$name.dar"
  install -m 0644 "$manifest" "$app_dir/build/dars/$name.json"
done

node "$app_dir/scripts/generate-package-ids.js" .daml/package-database/metadata.json "${manifests[@]}"
