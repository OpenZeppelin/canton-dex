#!/usr/bin/env bash
# Build tools alongside LocalNet, then start the DEX after both jobs succeed.
set -euo pipefail
set -m # Each child CLI and its subprocesses get a process group we can cancel.
umask 077

repo_root="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
caller_root=$PWD
compose=(docker compose)
if [[ -n "${COMPOSE_FILE:-}" ]]; then
  separator=${COMPOSE_PATH_SEPARATOR:-:}
  IFS="$separator" read -r -a compose_files <<< "$COMPOSE_FILE"
else
  compose_files=("$repo_root/docker/compose.dev.yaml")
fi
for file in "${compose_files[@]}"; do
  if [[ "$file" != /* ]]; then file="$caller_root/$file"; fi
  directory="$(CDPATH= cd -- "$(dirname -- "$file")" && pwd)"
  compose+=(-f "$directory/$(basename -- "$file")")
done
cd "$repo_root"
if [[ $# -ne 0 ]]; then
  printf 'Use COMPOSE_FILE and COMPOSE_PROJECT_NAME to select a Compose stack.\n' >&2
  exit 2
fi

./scripts/prepare-localnet.sh

project="$("${compose[@]}" config --format yaml | awk '/^name: / && !seen {print $2; seen=1}')"
if [[ ! "$project" =~ ^[a-z0-9][a-z0-9_-]*$ ]]; then
  printf 'Cannot identify the Compose project; refusing to start services.\n' >&2
  exit 1
fi
context="$(docker context show)"
if [[ -n "${DOCKER_HOST:-}" && -z "${DOCKER_CONTEXT:-}" ]]; then endpoint=$DOCKER_HOST
else endpoint="$(docker context inspect "$context" --format '{{.Endpoints.docker.Host}}')"; fi
context_hash="$(printf '%s\n' "$endpoint" | cksum | awk '{print $1}')"
lock_directory="${TMPDIR:-/tmp}/canton-dex-docker-run-$project-$context_hash.lock"
build_pid= infra_pid= task_pid=
lock_owned=false
infra_started=false
snapshot_ids=()
snapshot_running_ids=()
snapshot_running_services=()
snapshot_stopped_ids=()

contains() {
  local expected=$1 value
  shift
  for value in "$@"; do if [[ "$value" = "$expected" ]]; then return 0; fi; done
  return 1
}

container_info() {
  docker inspect --format '{{.Id}} {{.State.Running}} {{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}} {{index .Config.Labels "com.docker.compose.oneoff"}}' "$1"
}

snapshot_project() {
  local id information container running owner service oneoff ids
  ids="$(docker ps -a --filter "label=com.docker.compose.project=$project" --format '{{.ID}}')"
  while IFS= read -r id; do
    [[ -n "$id" ]] || continue
    information="$(container_info "$id")"
    read -r container running owner service oneoff <<< "$information"
    [[ "$owner" = "$project" && -n "$service" ]] || continue
    snapshot_ids+=("$container")
    if [[ "$running" = true ]]; then
      snapshot_running_ids+=("$container")
      if [[ "$oneoff" != True && "$oneoff" != true ]]; then snapshot_running_services+=("$service"); fi
    else snapshot_stopped_ids+=("$container"); fi
  done <<< "$ids"
}

cancel_job() {
  local pid=$1 attempt
  [[ -n "$pid" ]] || return 0
  kill -TERM -- "-$pid" 2>/dev/null || true
  for attempt in {1..20}; do
    if ! kill -0 -- "-$pid" 2>/dev/null; then break; fi
    sleep 0.1
  done
  kill -KILL -- "-$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
}

restore_project() {
  local id information container running owner service oneoff ids
  ids="$(docker ps -a --filter "label=com.docker.compose.project=$project" --format '{{.ID}}')" || return 0
  while IFS= read -r id; do
    [[ -n "$id" ]] || continue
    information="$(container_info "$id" 2>/dev/null)" || continue
    read -r container running owner service oneoff <<< "$information"
    [[ "$owner" = "$project" && "$running" = true && -n "$service" ]] || continue
    # Preserve a previously running service even if the final `up` replaced its container.
    contains "$container" "${snapshot_running_ids[@]-}" && continue
    if [[ "$oneoff" != True && "$oneoff" != true ]] && contains "$service" "${snapshot_running_services[@]-}"; then continue; fi
    if ! contains "$container" "${snapshot_ids[@]-}" || contains "$container" "${snapshot_stopped_ids[@]-}"; then
      docker stop "$container" >/dev/null || true
    fi
  done <<< "$ids"
}

cleanup() {
  local status=$? active_jobs pid
  trap - EXIT INT TERM
  set +e
  # Include jobs launched just before a signal, before their PID assignment ran.
  active_jobs="$(jobs -p)"
  for pid in $active_jobs; do cancel_job "$pid"; done
  cancel_job "$build_pid"
  cancel_job "$infra_pid"
  cancel_job "$task_pid"
  if [[ "$status" -ne 0 && "$infra_started" = true ]]; then restore_project; fi
  if [[ "$lock_owned" = true && "$(cat "$lock_directory/pid" 2>/dev/null)" = "$$" ]]; then
    rm -rf "$lock_directory"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if ! mkdir "$lock_directory" 2>/dev/null; then
  owner_pid="$(cat "$lock_directory/pid" 2>/dev/null || true)"
  if [[ "$owner_pid" =~ ^[0-9]+$ ]] && kill -0 "$owner_pid" 2>/dev/null; then
    printf 'Docker startup already runs for project %s (PID %s).\n' "$project" "$owner_pid" >&2
  else
    printf 'Docker startup lock requires inspection before reuse: %s\n' "$lock_directory" >&2
  fi
  exit 1
fi
lock_owned=true
printf '%s\n' "$$" > "$lock_directory/pid"
printf '%s\n' "${compose_files[@]}" > "$lock_directory/compose-files"
snapshot_project

build_command=("${compose[@]}" build)
if [[ -n "${DEX_DOCKER_BUILD_BUILDER:-}" ]]; then build_command+=(--builder "$DEX_DOCKER_BUILD_BUILDER"); fi
case "${DEX_DOCKER_BUILD_NO_CACHE:-0}" in
  0|'') ;;
  1) build_command+=(--no-cache) ;;
  *) printf 'DEX_DOCKER_BUILD_NO_CACHE must be 0 or 1.\n' >&2; exit 2 ;;
esac

printf 'Building images while LocalNet starts (%s).\n' "$project"
build_command+=(contract-runtime-builder backend frontend)
"${build_command[@]}" </dev/null &
build_pid=$!
infra_started=true
# Retained participants can lack Compose dependency labels after --no-deps.
# Start them in the final phase, once the infrastructure is healthy.
"${compose[@]}" up -d --no-build --wait --wait-timeout 1200 app-db splice </dev/null &
infra_pid=$!

# Bash 3.2 has no wait -n. Poll only job completion, then collect its real status.
while [[ -n "$build_pid" || -n "$infra_pid" ]]; do
  if [[ -n "$build_pid" ]] && ! kill -0 "$build_pid" 2>/dev/null; then
    if wait "$build_pid"; then build_pid=;
    else status=$?; printf 'Image build failed (%s).\n' "$status" >&2; exit "$status"; fi
  fi
  if [[ -n "$infra_pid" ]] && ! kill -0 "$infra_pid" 2>/dev/null; then
    if wait "$infra_pid"; then infra_pid=;
    else status=$?; printf 'LocalNet startup failed (%s).\n' "$status" >&2; exit "$status"; fi
  fi
  if [[ -n "$build_pid" || -n "$infra_pid" ]]; then sleep 0.2; fi
done

"${compose[@]}" up -d --no-build --wait --wait-timeout 1200 frontend </dev/null &
task_pid=$!
wait "$task_pid"
task_pid=
provision_command=("${compose[@]}" run --rm --no-deps \
  -v "$repo_root/docker/env/bootstrap.env:/app/keycloak.env:ro" \
  -e DEX_KEYCLOAK_URL=http://keycloak:8082)
if [[ -n "${DEX_WEB_ORIGIN:-}" ]]; then provision_command+=(-e "DEX_WEB_ORIGIN=$DEX_WEB_ORIGIN"); fi
provision_command+=(frontend node --env-file=/app/keycloak.env scripts/provision-keycloak.mjs)
"${provision_command[@]}" </dev/null &
task_pid=$!
wait "$task_pid"
task_pid=
printf '\nFrontend: http://localhost:5180\nBackend: http://localhost:18080\nKeycloak: http://localhost:18082\n'
