#!/usr/bin/env bash
# Cache image layers only. Databases, volumes and runner state stay disposable.
set -euo pipefail
repo_root="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
archive="$repo_root/integration/.cache/docker-images.tar.zst"

image_tag() {
  local kind=$1 dockerfile checksum bytes filename
  case "$kind" in
    keycloak) dockerfile=integration/runtime/Dockerfile.keycloak ;;
    backend) dockerfile=backend/Dockerfile ;;
    compiler) dockerfile=contracts/Dockerfile ;;
    *) printf 'Unknown cached image: %s\n' "$kind" >&2; return 2 ;;
  esac
  read -r checksum bytes filename < <(cksum "$repo_root/$dockerfile") || return
  printf 'canton-dex-integration-%s:%s-%s\n' "$kind" "$checksum" "$bytes"
}

build_image() {
  local image=$1
  shift
  if ! docker image inspect "$image" >/dev/null 2>&1; then
    docker build --tag "$image" "$@"
  fi
}

case "${1:-}" in
  keycloak-image)
    image_tag keycloak
    ;;
  image-tag)
    [[ $# -eq 2 ]] || { printf 'image-tag requires keycloak, backend or compiler.\n' >&2; exit 2; }
    image_tag "$2"
    ;;
  restore)
    [[ -f "$archive" ]] || exit 0
    zstd -d -c -- "$archive" | docker load --quiet
    ;;
  save)
    # The extracted LocalNet includes executable files mounted by its containers.
    (umask 022; bash "$repo_root/scripts/prepare-localnet.sh")
    compose=(docker compose -f "$repo_root/docker/compose.dev.yaml")
    export LOCALNET_PROFILE=minimal
    services=(postgres keycloak application-participant)
    "${compose[@]}" pull --ignore-buildable "${services[@]}"
    keycloak_image=$(image_tag keycloak)
    backend_image=$(image_tag backend)
    compiler_image=$(image_tag compiler)
    build_image "$keycloak_image" --file "$repo_root/integration/runtime/Dockerfile.keycloak" "$repo_root/integration/runtime"
    build_image "$backend_image" --target development "$repo_root/backend"
    build_image "$compiler_image" --target runtime "$repo_root/contracts"
    inventory=$("${compose[@]}" config --format json | jq -r '.services[$ARGS.positional[]].image' --args "${services[@]}" | LC_ALL=C sort -u)
    images=("$keycloak_image" "$backend_image" "$compiler_image")
    while IFS= read -r image; do
      docker image inspect "$image" >/dev/null 2>&1 && images+=("$image")
    done <<< "$inventory"
    [[ ${#images[@]} -gt 0 ]] || exit 0
    mkdir -p "$(dirname -- "$archive")"
    trap 'rm -f "$archive.tmp"' EXIT
    docker save "${images[@]}" | zstd -T1 -1 -q -o "$archive.tmp"
    mv "$archive.tmp" "$archive"
    ;;
  *)
    printf 'Usage: %s restore | save | keycloak-image | image-tag KIND\n' "$0" >&2
    exit 2
    ;;
esac
