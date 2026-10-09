#!/usr/bin/env bash
# One stack per invocation; each test file owns its database, backend and identities.
set -euo pipefail
umask 077
repo_root="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
integration_dir="$repo_root/integration"

[[ $# -le 1 ]] || { printf 'Usage: %s [SCENARIO | --list]\n' "$0" >&2; exit 2; }
selection=${1:-${SCENARIO:-all}}
shopt -s nullglob
selectors=() queued=() case_files=()
for directory in "$integration_dir/scenarios"/*/; do
  feature=$(basename "$directory")
  files=("$directory"*.test.ts)
  [[ ${#files[@]} -gt 0 ]] || continue
  selectors+=("$feature")
  for file in "${files[@]}"; do
    stem=$(basename "$file" .test.ts)
    label="$feature/$stem"
    [[ "$label" =~ ^[a-z][a-z0-9-]*/[a-z][a-z0-9-]*$ ]] || { printf 'Invalid scenario: %s\n' "$label" >&2; exit 2; }
    selectors+=("$feature-$stem")
    [[ "$selection" == all || "$selection" == "$feature" || "$selection" == "$feature-$stem" ]] || continue
    # Start expiry waits early so they overlap the other files.
    case "$label" in
      settlement/automatic) priority=0 ;;
      */*recovery*|restart/*|swap/lifecycle) priority=1 ;;
      *) priority=2 ;;
    esac
    queued+=("$priority:$label")
  done
done
[[ ${#selectors[@]} -gt 0 ]] || { printf 'No integration scenarios found.\n' >&2; exit 2; }
if [[ "$selection" == --list ]]; then
  printf '%s\n' "${selectors[@]}" | awk 'BEGIN {printf "["} {printf "%s\"%s\"", (NR > 1 ? "," : ""), $0} END {print "]"}'
  exit 0
fi
[[ ${#queued[@]} -gt 0 ]] || { printf 'Unknown integration scenario: %s\n' "$selection" >&2; exit 2; }
while IFS=: read -r priority label; do case_files+=("$label"); done < <(printf '%s\n' "${queued[@]}" | LC_ALL=C sort)
expected_files=${#case_files[@]}
workers=${INTEGRATION_WORKERS:-8}
[[ "$workers" =~ ^([1-9]|1[0-6])$ ]] || { printf 'INTEGRATION_WORKERS must be an integer from 1 to 16.\n' >&2; exit 2; }
command -v docker >/dev/null || { printf 'Docker is required.\n' >&2; exit 2; }

run_command() {
  local status=0
  "$@" <&0 4>&- 5>&- &
  active_command_pid=$!
  wait "$active_command_pid" || status=$?
  active_command_pid=
  return "$status"
}
stop_command() {
  [[ -n "$active_command_pid" ]] || return 0
  kill -KILL "$active_command_pid" 2>/dev/null || true
  wait "$active_command_pid" 2>/dev/null || true
  active_command_pid=
}
run_bounded() {
  local deadline=$((SECONDS + $1)) status=0
  shift
  "$@" 4>&- 5>&- &
  active_command_pid=$!
  while kill -0 "$active_command_pid" 2>/dev/null; do
    if [[ "$SECONDS" -ge "$deadline" ]]; then stop_command; return 124; fi
    sleep 0.1
  done
  wait "$active_command_pid" || status=$?
  active_command_pid=
  return "$status"
}
capture() {
  local phase_label=$1
  shift
  mkdir -p "$logs_dir/$(dirname "$phase_label")"
  run_command "$@" </dev/null > "$logs_dir/$phase_label.log" 2>&1
}
progress() {
  printf '[%3ss] %s\n' "$SECONDS" "$*" >&4
}
shared_services_identity() {
  local id ids=()
  while IFS= read -r id; do ids+=("$id"); done < <("${compose[@]}" ps --quiet "${shared_services[@]}")
  [[ ${#ids[@]} -eq ${#shared_services[@]} ]] || return 1
  docker inspect --format '{{.Id}} {{.State.StartedAt}} {{.RestartCount}}' "${ids[@]}" | LC_ALL=C sort
}
finish_case() {
  local status=$? stopped=0
  exec 1>&4 2>&5
  trap - EXIT
  trap '' INT TERM
  set +e
  stop_command
  run_bounded 3 docker stop --time 2 "$backend_name" >/dev/null 2>&1 || stopped=$?
  [[ "$status" -ne 0 ]] || status=$stopped
  if [[ "$status" -ne 0 ]]; then run_bounded 3 docker logs "$backend_name" > "$logs_dir/$label/backend.log" 2>&1; fi
  exit "$status"
}
run_case() {
  case_id=$1 label=$2 active_command_pid=
  backend_name="$project-backend-$case_id"
  trap finish_case EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  progress "SETUP $label"
  export DEX_INTEGRATION_CASE=$case_id DEX_INTEGRATION_DATABASE="dex_integration_$case_id"
  export DEX_BOOTSTRAP_FIXTURE_NAMESPACE="case-$case_id" DEX_TEST_BASE_URL="http://$backend_name:8080"
  mkdir -p "$logs_dir/$label"
  if [[ "$case_id" -ne 1 ]]; then
    capture "$label/bootstrap" "${compose[@]}" run -T --rm --no-deps contract-bootstrap
  fi
  if [[ "$label" == operator-succession/* ]]; then
    capture "$label/provision" "${compose[@]}" run -T --rm --no-deps integration-runner node --import tsx runtime/provision.ts
  fi
  capture "$label/backend-start" "${compose[@]}" run -T -d --no-deps --name "$backend_name" backend
  test_phase=test
  if [[ "$label" == restart/* ]]; then
    progress "$label: preparing pending requests"
    capture "$label/prepare" "${compose[@]}" run -T --rm --no-deps -e INTEGRATION_RESTART_PHASE=prepare integration-runner node --import tsx runtime/restart-phase.ts
    capture "$label/backend-stop" docker stop --time 2 "$backend_name"
    progress "$label: waiting for expiry and withdrawing with backend stopped"
    capture "$label/offline" "${compose[@]}" run -T --rm --no-deps -e INTEGRATION_RESTART_PHASE=offline integration-runner node --import tsx runtime/restart-phase.ts
    progress "$label: restarting backend"
    capture "$label/backend-restart" docker start "$backend_name"
    test_phase=verify
  fi
  run_command "${compose[@]}" --progress quiet run -T --rm --no-deps \
    -e INTEGRATION_PROGRESS_FD=3 -v "$logs_dir/$label:/logs" integration-runner sh -c \
    'exec node node_modules/vitest/vitest.mjs run "$1" 3>&1 >"/logs/$2.log" 2>&1' \
    sh "scenarios/$label.test.ts" "$test_phase" 2> "$logs_dir/$label/runner.log"
}
cleanup() {
  local status=$? cleanup_status=0 output_status=0 pid
  exec 1>&4 2>&5
  trap - EXIT
  trap '' INT TERM
  set +e
  progress 'Removing integration stack'
  stop_command
  for pid in $(jobs -pr); do kill "$pid" 2>/dev/null; done
  wait
  if [[ "$status" -ne 0 ]]; then run_bounded 3 "${compose[@]}" logs --no-color > "$logs_dir/shared-services.log" 2>&1; fi
  # Stop all writers before filtering secrets from console output.
  if run_bounded 30 "${compose[@]}" down --volumes --remove-orphans --timeout 2 > "$logs_dir/cleanup.log" 2>&1; then
    if [[ "$image_ready" == true ]]; then
      run_bounded 5 docker run --network none --name "$project-logs" --label "com.docker.compose.project=$project" \
        --env-file "$repo_root/docker/env/backend.env" --env-file "$repo_root/docker/env/bootstrap.env" \
        -e "INTEGRATION_EXIT_CODE=$status" -e "GITHUB_ACTIONS=${GITHUB_ACTIONS:-false}" \
        -v "$DEX_INTEGRATION_STATE:/state:ro" -v "$logs_dir:/logs:ro" \
        "$DEX_INTEGRATION_IMAGE" node runtime/redact.mjs > "$work/console.txt" 2> "$work/redaction-errors.txt" || output_status=$?
      run_bounded 3 docker rm --force "$project-logs" >> "$work/redaction-errors.txt" 2>&1 || output_status=$?
      if [[ "$output_status" -eq 0 ]]; then
        cat "$work/console.txt" || cleanup_status=$?
      else
        cleanup_status=$output_status
        printf 'Log filtering failed; raw logs withheld.\n' >&2
      fi
    else
      printf 'Runner image unavailable; raw logs withheld.\n' >&2
    fi
  else
    cleanup_status=$?
    printf 'Project cleanup failed: %s. Raw logs withheld.\n' "$project" >&2
  fi
  run_bounded 3 docker image rm "$DEX_INTEGRATION_IMAGE" "$DEX_INTEGRATION_BACKEND_IMAGE" "$DEX_INTEGRATION_COMPILER_IMAGE" >/dev/null 2>&1 || cleanup_status=$?
  rm -rf "$work" || cleanup_status=$?
  [[ "$status" -ne 0 ]] || status=$cleanup_status
  if [[ "$status" -ne 0 ]]; then printf 'Integration failed (exit %s).\n' "$status" >&2; fi
  exit "$status"
}

work=$(mktemp -d "${TMPDIR:-/tmp}/canton-dex-integration.XXXXXX")
project="dex-integration-$(date +%s)-$$"
export DEX_INTEGRATION_PROJECT=$project LOCALNET_PROFILE=minimal
export DEX_INTEGRATION_CASE=1 DEX_INTEGRATION_DATABASE=dex_integration_1 DEX_BOOTSTRAP_FIXTURE_NAMESPACE=case-1
export DEX_TEST_BASE_URL=http://backend:8080
export DEX_INTEGRATION_BACKEND_SOURCE="$work/backend" DEX_INTEGRATION_STATE="$work/state"
export DEX_INTEGRATION_IMAGE="$project:runner"
logs_dir="$work/logs"
export DEX_INTEGRATION_BACKEND_IMAGE="$project:backend" DEX_INTEGRATION_COMPILER_IMAGE="$project:compiler"
export DEX_INTEGRATION_KEYCLOAK_IMAGE
DEX_INTEGRATION_KEYCLOAK_IMAGE=$(bash "$integration_dir/runtime/cache.sh" keycloak-image)
compose=(docker compose --project-name "$project" -f "$repo_root/docker/compose.dev.yaml" -f "$integration_dir/runtime/compose.yaml")
shared_services=(postgres keycloak application-participant)
active_command_pid= image_ready=false
exec 4>&1 5>&2
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir -p "$work/backend" "$logs_dir"
chmod 755 "$work/backend"
# Keep state directories and Compose env files owned by the host runner on Linux.
for index in "${!case_files[@]}"; do
  directory="$work/state/$((index + 1))"
  mkdir -p "$directory"
  touch "$directory/bootstrap.env" "$directory/operator.env"
done

# LocalNet's unprivileged containers must be able to read the extracted scripts.
progress 'Preparing integration environment'
capture localnet-source bash -c 'umask 022; exec "$1"' bash "$repo_root/scripts/prepare-localnet.sh"
tar -C "$repo_root/backend" --exclude='./node_modules' --exclude='./dist' --exclude='./build' \
  --exclude='./src/canton/generated' --exclude='./src/canton/package-ids.generated.ts' -cf - . | tar -C "$work/backend" -xf -
progress 'Starting Canton, PostgreSQL and Keycloak'
if ! docker image inspect "$DEX_INTEGRATION_KEYCLOAK_IMAGE" >/dev/null 2>&1; then capture keycloak-image "${compose[@]}" build keycloak; fi
capture shared-services-start "${compose[@]}" up -d --no-build postgres keycloak
"${compose[@]}" up -d --no-build application-participant keycloak > "$logs_dir/infrastructure.log" 2>&1 &
infrastructure_pid=$!
build_services=()
for tool in backend compiler; do
  cached_image=$(bash "$integration_dir/runtime/cache.sh" image-tag "$tool")
  if [[ "$tool" == backend ]]; then service=backend; else service=contract-runtime-builder; fi
  if docker image inspect "$cached_image" >/dev/null 2>&1; then
    docker tag "$cached_image" "$project:$tool"
  else
    build_services+=("$service")
  fi
done
progress 'Building test images'
if [[ ${#build_services[@]} -gt 0 ]]; then capture tools-build "${compose[@]}" build "${build_services[@]}"; fi
capture runner-build "${compose[@]}" build integration-runner
image_ready=true
progress 'Compiling contracts and backend'
capture preparation-start "${compose[@]}" up -d --no-build backend-prepare
preparation_container=$("${compose[@]}" ps --all --quiet backend-prepare)
capture preparation-ready docker wait "$preparation_container"
read -r preparation_status < "$logs_dir/preparation-ready.log"
[[ "$preparation_status" == 0 ]] || exit "$preparation_status"
progress 'Waiting for Canton and Keycloak'
wait "$infrastructure_pid"
capture ledger-ready "${compose[@]}" up -d --no-build --no-deps --wait --wait-timeout 180 application-participant keycloak
progress 'Creating databases and identities'
capture databases "${compose[@]}" exec -T postgres bash /integration/init-databases.sh "$expected_files"
capture operator-identities "${compose[@]}" run -T --rm --no-deps integration-runner node --import tsx runtime/provision.ts --prepare-operators "$expected_files"
progress 'Bootstrapping ledger fixtures'
capture warm-bootstrap "${compose[@]}" run -T --rm --no-deps contract-bootstrap
capture warm-provision "${compose[@]}" run -T --rm --no-deps integration-runner node --import tsx runtime/provision.ts --warm
capture shared-services-ready "${compose[@]}" up -d --no-build --no-deps --wait --wait-timeout 180 "${shared_services[@]}"
capture shared-services-before shared_services_identity

pids=()
for index in "${!case_files[@]}"; do
  while [[ $(jobs -pr | wc -l) -ge "$workers" ]]; do sleep 0.2; done
  run_case "$((index + 1))" "${case_files[$index]}" &
  pids+=("$!")
done
status=0
for pid in "${pids[@]}"; do
  wait "$pid" || { result=$?; [[ "$status" -ne 0 ]] || status=$result; }
done
capture shared-services-after shared_services_identity || { [[ "$status" -ne 0 ]] || status=1; }
cmp -s "$logs_dir/shared-services-before.log" "$logs_dir/shared-services-after.log" || { [[ "$status" -ne 0 ]] || status=1; }
exit "$status"
