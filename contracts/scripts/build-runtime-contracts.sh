#!/usr/bin/env bash
# Compile runtime packages only when their inputs change. Publish complete,
# immutable generations so bootstrap can read one DAR pair while another builds.
set -euo pipefail

source_directory=${DEX_CONTRACT_SOURCE_DIRECTORY:-/contracts}
dar_directory=${DEX_CONTRACT_DAR_DIRECTORY:-/dars}
dpm_bin=${DPM_BIN:-dpm}
toolchain_version=${DEX_DAML_TOOLCHAIN_VERSION:?The tools image must identify its Daml toolchain}
compiler_version=${DEX_DAML_COMPILER_VERSION:-}
if [[ -n "$compiler_version" ]]; then
  sdk_version=${DEX_DAML_SDK_VERSION:?The compiler image must identify its original SDK bundle}
  [[ "$compiler_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || {
    printf 'Invalid compiler component version\n' >&2; exit 1;
  }
  [[ -z ${DPM_SDK_VERSION:-} ]] || {
    printf 'DPM_SDK_VERSION cannot override a component-only runtime build\n' >&2; exit 1;
  }
fi
source "$source_directory/scripts/dar-manifest.sh"

mkdir -p "$dar_directory/generations" "$dar_directory/cache"
dar_directory=$(cd "$dar_directory" && pwd -P)
# One writer across normal startup and manual contract refresh containers.
exec 9>"$dar_directory/.build.lock"
flock -x 9

work=$(mktemp -d)
staging_directory=
pointer=
cleanup() {
  rm -rf "$work"
  [[ -z "$staging_directory" ]] || rm -rf "$staging_directory"
  [[ -z "$pointer" ]] || rm -f "$pointer"
}
trap cleanup EXIT

mkdir "$work/contracts"
# Fingerprint the same copy that gets compiled, including filenames so removals
# and renames invalidate the cache. Source tests and all compiler outputs are
# deliberately absent from the runtime key; the full test helper is unchanged.
tar -C "$source_directory" --exclude=.daml -cf - . | tar -C "$work/contracts" -xf -
cd "$work/contracts"
unset DAML_PACKAGE
runtime_inputs=(
  daml.yaml multi-package.yaml Dockerfile daml api/daml.yaml api/daml
  faucet/daml.yaml faucet/daml scripts/build-runtime-contracts.sh scripts/dar-manifest.sh
  scripts/generate-package-ids.mjs
)
fingerprint=$(
  {
    printf '%s\0' 'runtime-dars-v1' "$toolchain_version" "${DPM_SDK_VERSION:-}" "$compiler_version" "${DEX_DAML_SDK_VERSION:-}"
    {
      find "${runtime_inputs[@]}" -type f -print0 || exit 1
      find dars -type f -name '*.dar' -print0 || exit 1
    } | LC_ALL=C sort -z | xargs -0 sha256sum --zero
  } | sha256sum | cut -d' ' -f1
)

# The minimal image selects components rather than a complete SDK. Change only
# this disposable copy before both compilation and cached DAR inspection, so
# DPM never resolves the full SDK on a cache hit.
if [[ -n "$compiler_version" ]]; then
  # Refuse an SDK bump until the image's component pins are updated as well.
  for config in daml.yaml api/daml.yaml faucet/daml.yaml multi-package.yaml; do
    if ! awk -v expected="$sdk_version" '
      /^sdk-version:/ { found++; if ($2 != expected) exit 1 }
      END { if (found != 1) exit 1 }
    ' "$config"; then
      printf 'Config %s must use SDK %s with this compiler image\n' "$config" "$sdk_version" >&2
      exit 1
    fi
  done
  for package in . api faucet; do
    awk '!/^sdk-version:/' "$package/daml.yaml" > "$work/package.yaml"
    mv "$work/package.yaml" "$package/daml.yaml"
  done
  printf 'packages:\n  - api\n  - .\n  - faucet\ncomponents:\n  - damlc:%s\n' \
    "$compiler_version" > multi-package.yaml
fi

replace_pointer() {
  local target=$1 destination=$2
  pointer="$dar_directory/.pointer-$(basename "$work")"
  ln -s "$target" "$pointer"
  mv -Tf "$pointer" "$destination"
  pointer=
}

generate_package_ids() {
  local directory=$1 output=$2
  "$dpm_bin" inspect-dar --json "$directory/$DEX_DAR_FILE" > "$work/dex.json"
  "$dpm_bin" inspect-dar --json "$directory/$FAUCET_DAR_FILE" > "$work/faucet.json"
  node scripts/generate-package-ids.mjs \
    --dex "$work/dex.json" --faucet "$work/faucet.json" --output "$output"
}

cache_pointer="$dar_directory/cache/$fingerprint"
cached_directory=$(readlink -f "$cache_pointer" 2>/dev/null || true)
if [[ "$cached_directory" == "$dar_directory/generations/$fingerprint-"* && -d "$cached_directory" ]] &&
  write_dar_manifest "$fingerprint" "$cached_directory" > "$work/expected-manifest.json" &&
  cmp -s "$work/expected-manifest.json" "$cached_directory/manifest.json"; then
  # Check against inspected DAR metadata, rather than trusting an ignored host
  # file or a stale generated artifact. Repair by publishing a new generation;
  # readers of the previous immutable generation keep their original files.
  generate_package_ids "$cached_directory" "$work/package-ids.generated.ts"
  if [[ -f "$cached_directory/package-ids.generated.ts" && ! -L "$cached_directory/package-ids.generated.ts" ]] &&
    cmp -s "$work/package-ids.generated.ts" "$cached_directory/package-ids.generated.ts"; then
    replace_pointer "generations/$(basename "$cached_directory")" "$dar_directory/current"
    printf 'Runtime DAR cache hit: %s\n' "$fingerprint"
    exit 0
  fi
  staging_directory=$(mktemp -d "$dar_directory/generations/.staging-$fingerprint-XXXXXXXX")
  install -m 0644 "$cached_directory/$DEX_DAR_FILE" "$cached_directory/$FAUCET_DAR_FILE" "$staging_directory/"
  install -m 0644 "$work/package-ids.generated.ts" "$staging_directory/"
  printf 'Recovered runtime package IDs from cached DARs: %s\n' "$fingerprint"
fi

if [[ -z "$staging_directory" ]]; then
  printf 'Compiling runtime DARs: %s\n' "$fingerprint"
  # DEX's multi-package dependency graph also builds api. Test packages are built
  # only by the full build-contracts.sh helper, never as an application dependency.
  DAML_PACKAGE=. "$dpm_bin" build
  DAML_PACKAGE=faucet "$dpm_bin" build

  api_main=$(dar_main_dalf "api/.daml/dist/$API_DAR_FILE")
  [[ "$api_main" =~ -([0-9a-f]{64})\.dalf$ ]] || { printf 'Invalid API Main-Dalf\n' >&2; exit 1; }
  api_package_id=${BASH_REMATCH[1]}
  if ! dar_package_ids ".daml/dist/$DEX_DAR_FILE" | grep -Fx -- "$api_package_id" >/dev/null; then
    printf 'The DEX DAR is missing its compiled API dependency\n' >&2
    exit 1
  fi

  staging_directory=$(mktemp -d "$dar_directory/generations/.staging-$fingerprint-XXXXXXXX")
  install -m 0644 ".daml/dist/$DEX_DAR_FILE" "faucet/.daml/dist/$FAUCET_DAR_FILE" "$staging_directory/"
  generate_package_ids "$staging_directory" "$staging_directory/package-ids.generated.ts"
fi
write_dar_manifest "$fingerprint" "$staging_directory" > "$staging_directory/manifest.json"
# mktemp creates mode 0700 directories. Bootstrap runs as node and reads this
# shared volume, so published artifacts need traversal/read access for it.
chmod 0755 "$staging_directory"
chmod 0644 "$staging_directory/manifest.json" "$staging_directory/package-ids.generated.ts"
generation_name=${staging_directory##*/}
generation_name=${generation_name#.staging-}
generation_directory="$dar_directory/generations/$generation_name"
mv -T "$staging_directory" "$generation_directory"
staging_directory=
# Publication happens only after both files and the inventory are complete.
replace_pointer "../generations/$generation_name" "$cache_pointer"
replace_pointer "generations/$generation_name" "$dar_directory/current"
printf 'Published runtime DAR generation: %s\n' "$generation_name"
