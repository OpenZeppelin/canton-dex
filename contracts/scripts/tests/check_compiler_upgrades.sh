#!/usr/bin/env bash
# Check native upgrade validation using only DPM and the damlc component.
# Run in the preinstalled tools image with --network none; all fixtures are temporary.
set -euo pipefail

if [[ $# -ne 0 ]]; then
  printf 'Usage: %s\n' "$0" >&2
  exit 2
fi

dpm_bin=${DPM_BIN:-dpm}
compiler_version=${DEX_DAML_COMPILER_VERSION:-3.5.2}
unset DAML_PACKAGE DPM_SDK_VERSION
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

write_package() {
  local directory=$1 version=$2 field_type=$3
  mkdir -p "$work/$directory/daml"
  cat > "$work/$directory/daml.yaml" <<EOF
components:
  - damlc:$compiler_version
name: dex-compiler-upgrade-check
version: $version
source: daml
dependencies:
  - daml-prim
  - daml-stdlib
build-options:
  - --target=2.3
EOF
  cat > "$work/$directory/daml/Main.daml" <<EOF
module Main where

template Example
  with
    owner : Party
    label : $field_type
  where
    signatory owner
EOF
}

build_package() {
  (cd "$work/$1" && "$dpm_bin" build) > "$work/$1.log" 2>&1
}

require_build() {
  if ! build_package "$1"; then
    cat "$work/$1.log" >&2
    printf 'Expected %s to compile.\n' "$1" >&2
    exit 1
  fi
}

write_package baseline 1.0.0 Text
require_build baseline
baseline_dar=../baseline/.daml/dist/dex-compiler-upgrade-check-1.0.0.dar

write_package compatible 1.1.0 Text
printf 'upgrades: %s\n' "$baseline_dar" >> "$work/compatible/daml.yaml"
require_build compatible

# Prove the altered source is valid on its own before requiring upgrade rejection.
write_package incompatible 2.0.0 Int
require_build incompatible
printf 'upgrades: %s\n' "$baseline_dar" >> "$work/incompatible/daml.yaml"
rm -rf "$work/incompatible/.daml"
if build_package incompatible; then
  printf 'Compiler accepted an incompatible Text-to-Int template field upgrade.\n' >&2
  exit 1
fi
if ! grep -F 'has changed the types of some of its original fields' "$work/incompatible.log" >/dev/null; then
  cat "$work/incompatible.log" >&2
  printf 'Build failed without the expected compiler upgrade diagnostic.\n' >&2
  exit 1
fi

printf 'Native compiler upgrade checks passed: compatible accepted; Text-to-Int rejected.\n'
