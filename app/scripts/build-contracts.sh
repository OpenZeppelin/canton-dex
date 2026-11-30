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

shopt -s nullglob
dex_dars=(.daml/dist/*.dar)
token_dars=(dars/*.dar)
faucet_dars=(demo/faucet/.daml/dist/*.dar)
if [[ ${#dex_dars[@]} -ne 1 || ${#token_dars[@]} -ne 1 || ${#faucet_dars[@]} -ne 1 ]]; then
  printf 'Expected one DEX DAR, one vendored token DAR and one demo faucet DAR.\n' >&2
  exit 1
fi

mkdir -p "$app_dir/build/dars" "$app_dir/build/demo-dars"
manifests=()
for dar in "${dex_dars[@]}" "${token_dars[@]}"; do
  target="$app_dir/build/dars/$(basename "$dar")"
  install -m 0644 "$dar" "$target"
  manifest="${dar%.dar}.json"
  dpm damlc inspect-dar "$dar" --json > "$manifest"
  install -m 0644 "$manifest" "${target%.dar}.json"
  manifests+=("$manifest")
done
# Demo packages stay out of build/dars, so deploying that directory never uploads them.
faucet_target="$app_dir/build/demo-dars/$(basename "${faucet_dars[0]}")"
install -m 0644 "${faucet_dars[0]}" "$faucet_target"
dpm damlc inspect-dar "${faucet_dars[0]}" --json > "${faucet_target%.dar}.json"

node "$app_dir/scripts/generate-package-ids.js" .daml/package-database/metadata.json "${manifests[@]}"
