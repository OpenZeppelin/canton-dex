#!/usr/bin/env bash
# Build a temporary contracts copy, derive backend package IDs, and optionally test it.
set -euo pipefail

run_tests=false
if [[ "${1:-}" == --test ]]; then
    run_tests=true
    shift
fi

if [[ $# -gt 2 ]]; then
    printf 'Usage: %s [--test] [DAR_DIRECTORY [PACKAGE_IDS_FILE]]\n' "$0" >&2
    exit 2
fi

repository_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
dar_directory="${1:-$repository_dir/build/dars}"
package_ids_file="${2:-$repository_dir/backend/src/canton/package-ids.generated.ts}"
generator="$repository_dir/contracts/scripts/generate-package-ids.mjs"
[[ "$dar_directory" = /* ]] || dar_directory="$PWD/$dar_directory"
[[ "$package_ids_file" = /* ]] || package_ids_file="$PWD/$package_ids_file"

if ! command -v node >/dev/null 2>&1; then
    printf 'Node.js not found. Install it to generate backend package IDs.\n' >&2
    exit 1
fi

dpm_bin="${DPM_BIN:-}"
if [[ -z "$dpm_bin" ]]; then
    dpm_bin="$(command -v dpm || printf '%s' "$HOME/.dpm/bin/dpm")"
fi
if ! command -v "$dpm_bin" >/dev/null 2>&1; then
    printf 'DPM not found. Install DPM or set DPM_BIN.\n' >&2
    exit 1
fi

java_bin="${JAVA_HOME:+$JAVA_HOME/bin/}java"
if ! "$java_bin" -version >/dev/null 2>&1; then
    printf 'Java not found. Set JAVA_HOME to a working JDK.\n' >&2
    exit 1
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/contracts"
tar -C "$repository_dir/contracts" --exclude=.daml -cf - . | tar -C "$work/contracts" -xf -
cd "$work/contracts"
unset DAML_PACKAGE
DAML_PACKAGE=. "$dpm_bin" install package
"$dpm_bin" build --all

shopt -s nullglob
dex_dars=(.daml/dist/*.dar)
faucet_dars=(faucet/.daml/dist/*.dar)
if [[ ${#dex_dars[@]} -ne 1 || ${#faucet_dars[@]} -ne 1 ]]; then
    printf 'Expected one DEX DAR and one faucet DAR from the fresh build.\n' >&2
    exit 1
fi

mkdir -p "$dar_directory"
install -m 0644 "${dex_dars[0]}" "${faucet_dars[0]}" "$dar_directory/"
"$dpm_bin" inspect-dar --json "${dex_dars[0]}" > "$work/dex.json"
"$dpm_bin" inspect-dar --json "${faucet_dars[0]}" > "$work/faucet.json"
node "$generator" \
    --dex "$work/dex.json" --faucet "$work/faucet.json" --output "$package_ids_file"
rm -f "$dar_directory/.built"
touch "$dar_directory/.built"

if [[ "$run_tests" == true ]]; then
    DAML_PACKAGE=tests "$dpm_bin" test
    DAML_PACKAGE=faucet/tests "$dpm_bin" test
fi
