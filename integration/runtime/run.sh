#!/usr/bin/env bash
# One invocation owns shared infrastructure; each file owns its authorities, DB and backend.
set -euo pipefail
umask 077
repo_root="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
integration_dir="$repo_root/integration"

scenarios=()
discovered_files=()
discovered_features=()
for directory in "$integration_dir/scenarios"/*; do
  [[ -d "$directory" ]] || continue
  name=${directory##*/}
  [[ "$name" =~ ^[a-z][a-z0-9-]*$ ]] || { printf 'Invalid feature directory: %s\n' "$name" >&2; exit 2; }
  feature_registered=false
  while IFS= read -r -u 3 file; do
    stem=$(basename -- "$file" .test.ts)
    [[ "$stem" =~ ^[a-z][a-z0-9-]*$ ]] || { printf 'Invalid integration test filename: %s\n' "$stem" >&2; exit 2; }
    if [[ "$feature_registered" == false ]]; then scenarios+=("$name"); feature_registered=true; fi
    scenarios+=("$name-$stem")
    discovered_files+=("$file")
    discovered_features+=("$name")
  done 3< <(find "$directory" -maxdepth 1 -type f -name '*.test.ts' | LC_ALL=C sort)
done
[[ ${#scenarios[@]} -gt 0 ]] || { printf 'No integration scenarios found.\n' >&2; exit 2; }
if [[ "${1:-}" == --list ]]; then
  [[ $# -eq 1 ]] || { printf 'Use --list alone.\n' >&2; exit 2; }
  printf '['
  separator=
  for scenario in "${scenarios[@]}"; do printf '%s"%s"' "$separator" "$scenario"; separator=,; done
  printf ']\n'
  exit 0
fi
[[ $# -le 1 ]] || { printf 'Usage: %s [SCENARIO | --list]\n' "$0" >&2; exit 2; }
selection=${1:-${SCENARIO:-all}}

# Slow expiry/restart cases enter the queue first, so their waits overlap other stories.
case_files=()
case_scenarios=()
for priority in 0 1 2; do
  for index in "${!discovered_files[@]}"; do
    file=${discovered_files[$index]}
    feature=${discovered_features[$index]}
    stem=$(basename -- "$file" .test.ts)
    [[ "$selection" == all || "$selection" == "$feature" || "$selection" == "$feature-$stem" ]] || continue
    case "$feature/$stem" in
      settlement/automatic) file_priority=0 ;;
      */*recovery*|restart/*|swap/lifecycle) file_priority=1 ;;
      *) file_priority=2 ;;
    esac
    [[ "$file_priority" -eq "$priority" ]] || continue
    case_files+=("$file")
    case_scenarios+=("$feature")
  done
done
[[ ${#case_files[@]} -gt 0 ]] || { printf 'Unknown integration scenario: %s\n' "$selection" >&2; exit 2; }
expected_files=${#case_files[@]}
workers=${INTEGRATION_WORKERS:-8}
[[ "$workers" =~ ^([1-9]|1[0-6])$ ]] || { printf 'INTEGRATION_WORKERS must be an integer from 1 to 16.\n' >&2; exit 2; }
command -v docker >/dev/null || { printf 'Docker is required.\n' >&2; exit 2; }
work="$(mktemp -d "${TMPDIR:-/tmp}/canton-dex-integration.XXXXXX")"
project="dex-integration-$(date +%s)-$$"
export DEX_INTEGRATION_PROJECT="$project"
# The first case also performs the one-time ledger/package initialization.
export DEX_INTEGRATION_CASE=1
export DEX_INTEGRATION_DATABASE=dex_integration_1
export DEX_BOOTSTRAP_FIXTURE_NAMESPACE=case-1
export DEX_TEST_BASE_URL=http://backend:8080
export DEX_INTEGRATION_BACKEND_SOURCE="$work/backend"
export DEX_INTEGRATION_STATE="$work/state"
artifact_destination="$integration_dir/.artifacts/$project"
export DEX_INTEGRATION_ARTIFACTS="$work/artifacts"
export DEX_INTEGRATION_BACKEND_IMAGE="$project:backend"
export DEX_INTEGRATION_IMAGE="$project:runner"
export LOCALNET_PROFILE=minimal
compose=(docker compose --project-name "$project" -f "$repo_root/docker/compose.dev.yaml" -f "$integration_dir/runtime/compose.yaml")
lane_pids=()
lane_case_ids=()
lane_started_seconds=()
recent_durations=()
image_ready=false
active_command_pid=
preparation_pid=
watchdog_pid=
aggregate_status=0
attempted_files=0
completed_files=0
exec 4>&1 5>&2
mkdir -p "$work/backend" "$work/state/1" "$work/results" "$DEX_INTEGRATION_ARTIFACTS"
chmod 755 "$work/backend"
: > "$work/state/1/bootstrap.env"
: > "$work/state/1/operator.env"

timing() {
  printf 'phase=%s commandSeconds=%s sanitationSeconds=%s exit=%s startedAtUTC=%s\n' "$1" "$2" "$3" "$4" "${5:-unknown}" \
    >> "$DEX_INTEGRATION_ARTIFACTS/timings.log"
}

run_interruptible() {
  local status=0
  "$@" 4>&- 5>&- &
  active_command_pid=$!
  wait "$active_command_pid" || status=$?
  active_command_pid=
  return "$status"
}

run_bounded() {
  local limit=$1 deadline status=0
  shift
  deadline=$((SECONDS + limit))
  [[ "$deadline" -le "${cleanup_command_deadline:-300}" ]] || deadline=${cleanup_command_deadline:-300}
  [[ "$SECONDS" -lt "$deadline" ]] || return 124
  "$@" 4>&- 5>&- &
  active_command_pid=$!
  while kill -0 "$active_command_pid" 2>/dev/null; do
    if [[ "$SECONDS" -ge "$deadline" ]]; then
      kill -KILL "$active_command_pid" 2>/dev/null || true
      wait "$active_command_pid" 2>/dev/null || true
      active_command_pid=
      return 124
    fi
    sleep 0.1
  done
  wait "$active_command_pid" 2>/dev/null || status=$?
  active_command_pid=
  return "$status"
}

sanitize() {
  local path redaction_status=0 removal_status=0 removal_output
  local redactor_name="$project-redactor-$DEX_INTEGRATION_CASE"
  if [[ "$image_ready" == true ]]; then
    # Reserve time to remove the exact writer even when SIGKILL stops only Docker's CLI.
    [[ "$(( ${cleanup_command_deadline:-300} - SECONDS ))" -ge 7 ]] || return 124
    # Independent of the Compose network, so cleanup can remove the owned project first.
    run_bounded 4 docker run --rm --network none --name "$redactor_name" \
      --label "com.docker.compose.project=$project" --label com.docker.compose.service=integration-redactor \
      --env-file "$repo_root/docker/env/backend.env" --env-file "$repo_root/docker/env/bootstrap.env" \
      -v "$DEX_INTEGRATION_STATE:/state:ro" -v "$DEX_INTEGRATION_ARTIFACTS:/artifacts" \
      "$DEX_INTEGRATION_IMAGE" node runtime/redact.mjs </dev/null 3<&- > "$work/state/$DEX_INTEGRATION_CASE/redaction.log" 2>&1 || redaction_status=$?
    run_bounded 2 docker rm --force "$redactor_name" \
      > "$work/state/$DEX_INTEGRATION_CASE/redactor-removal.log" 2>&1 || removal_status=$?
    [[ "$redaction_status" -eq 0 ]] || return "$redaction_status"
    if [[ "$removal_status" -ne 0 ]]; then
      removal_output=$(< "$work/state/$DEX_INTEGRATION_CASE/redactor-removal.log")
      # Successful --rm already removed it. Other daemon/removal failures fail closed.
      [[ "$removal_status" -eq 1 && "$removal_output" == *"No such container: $redactor_name"* ]] || return "$removal_status"
    fi
  else
    while IFS= read -r path; do
      run_bounded 1 sed -E 's/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/[REDACTED TOKEN]/g; s/((password|client_secret|privateKey|access_token)[" ]*[:=][ " ]*)[^ ,}]+/\1[REDACTED]/g' "$path" > "$work/state/$DEX_INTEGRATION_CASE/redacted.log" || return $?
      run_bounded 1 cp "$work/state/$DEX_INTEGRATION_CASE/redacted.log" "$path" || return $?
    done < <(find "$DEX_INTEGRATION_ARTIFACTS" -type f -name '*.log')
  fi
}

capture() {
  local label=$1 status=0 timing_status=0 started started_at command_seconds
  local current_log="$DEX_INTEGRATION_ARTIFACTS/$label.log"
  shift
  mkdir -p "$(dirname -- "$current_log")" || return $?
  printf 'Integration: %s\n' "$label"
  started_at=$(date -u '+%Y-%m-%dT%H:%M:%SZ') || return $?
  started=$SECONDS
  if declare -F "$1" >/dev/null; then
    "$@" </dev/null 3<&- > "$current_log" 2>&1 || status=$?
  else
    run_interruptible "$@" </dev/null 3<&- > "$current_log" 2>&1 || status=$?
  fi
  command_seconds=$((SECONDS - started))
  if [[ "$status" -ne 0 ]]; then
    # Diagnostics are published after every writer has stopped and one final redaction.
    printf 'Integration phase failed: %s (exit %s). See sanitized artifacts after cleanup.\n' "$label" "$status" >&2
  fi
  timing "$label" "$command_seconds" 0 "$status" "$started_at" || timing_status=$?
  if [[ "$status" -eq 0 ]]; then status=$timing_status; fi
  return "$status"
}

wait_service() {
  local service=$1 id status
  id="$("${compose[@]}" ps --all --quiet "$service")" || return $?
  [[ "$id" =~ ^[a-f0-9]{12,64}$ ]] || { printf 'Expected one container for service: %s\n' "$service" >&2; return 1; }
  run_interruptible docker wait "$id" > "$work/state/$DEX_INTEGRATION_CASE/service-exit-status" || return $?
  status="$(cat "$work/state/$DEX_INTEGRATION_CASE/service-exit-status")" || return $?
  [[ "$status" =~ ^(0|[1-9][0-9]{0,2})$ && "$status" -le 255 ]] || { printf 'Invalid container exit status: %s\n' "$service" >&2; return 1; }
  printf 'Service %s completed with exit %s.\n' "$service" "$status"
  return "$status"
}

wait_preparation() {
  local status=0
  wait "$preparation_pid" || status=$?
  preparation_pid=
  cat "$work/preparation.log" || return $?
  printf 'phase=preparation-overlap overlapWindowSeconds=%s exit=%s\n' \
    "$((SECONDS - preparation_started))" "$status" >> "$DEX_INTEGRATION_ARTIFACTS/timings.log"
  [[ "$status" -eq 0 ]] || return "$status"
  wait_service backend-prepare
}

shared_services_identity() {
  local service id information signature=
  for service in postgres keycloak canton splice application-participant; do
    id="$("${compose[@]}" ps --quiet "$service")" || return $?
    [[ -n "$id" ]] || { printf 'Shared service is missing: %s\n' "$service" >&2; return 1; }
    information="$(docker inspect --format '{{.Id}} {{.State.StartedAt}}' "$id")" || return $?
    printf 'Shared service %s: %s\n' "$service" "$information"
    signature="$signature|$information"
  done
  if [[ -n "${shared_signature:-}" && "$shared_signature" != "$signature" ]]; then
    printf 'Shared infrastructure was recreated or restarted during integration.\n' >&2
    return 1
  fi
  shared_signature=$signature
}

stop_tracked_command() {
  if [[ -n "$active_command_pid" ]]; then
    kill -KILL "$active_command_pid" 2>/dev/null || true
    wait "$active_command_pid" 2>/dev/null || true
    active_command_pid=
  fi
}

lane_cleanup() {
  local status=$? cleanup_status=0
  cleanup_command_deadline=298
  exec 1>&4 2>&5 4>&- 5>&-
  trap - EXIT
  # Preserve the original exit while cleanup finishes its bounded commands.
  trap '' INT TERM
  set +e
  stop_tracked_command
  # TERM may arrive before the lane's initial mkdir has completed.
  DEX_INTEGRATION_CASE=${case_id:-$DEX_INTEGRATION_CASE}
  case_label=${case_label:-interrupted-$DEX_INTEGRATION_CASE}
  case_started=${case_started:-$SECONDS}
  mkdir -p "$work/state/$DEX_INTEGRATION_CASE" "$DEX_INTEGRATION_ARTIFACTS/$case_label"
  if [[ -n "${backend_name:-}" ]]; then
    # It may not exist when setup failed before backend creation.
    run_bounded 3 docker logs "$backend_name" > "$DEX_INTEGRATION_ARTIFACTS/$case_label/backend.log" 2>&1
    run_bounded 3 docker stop --time 2 "$backend_name" > "$work/state/$DEX_INTEGRATION_CASE/backend-stop.log" 2>&1 || cleanup_status=$?
    if [[ "$cleanup_status" -ne 0 && "$status" -eq 0 ]]; then status=$cleanup_status; fi
    if [[ "$cleanup_status" -eq 124 ]]; then printf 'Backend cleanup exceeded its budget: %s\n' "$backend_name" >&2; fi
  fi
  printf '%s %s\n' "$status" "$((SECONDS - case_started))" > "$work/results/$DEX_INTEGRATION_CASE.result"
  exit "$status"
}

case_lane() {
  local case_id=$1 file=$2 scenario=$3 phase relative
  trap - EXIT INT TERM
  trap lane_cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  active_command_pid=
  preparation_pid=
  case_started=$SECONDS
  export DEX_INTEGRATION_CASE="$case_id"
  export DEX_INTEGRATION_DATABASE="dex_integration_$case_id"
  export DEX_BOOTSTRAP_FIXTURE_NAMESPACE="case-$case_id"
  backend_name="$project-backend-$case_id"
  export DEX_TEST_BASE_URL="http://$backend_name:8080"
  relative=${file#"$integration_dir/"}
  case_label="$scenario/$(basename -- "$file" .test.ts)"
  mkdir -p "$work/state/$case_id" "$DEX_INTEGRATION_ARTIFACTS/$case_label" || return $?
  if [[ "$case_id" -ne 1 ]]; then
    : > "$work/state/$case_id/bootstrap.env" || return $?
    : > "$work/state/$case_id/operator.env" || return $?
    capture "$case_label/identity" "${compose[@]}" run -T --rm --no-deps \
      integration-runner node --import tsx runtime/provision.ts --prepare-operator || return $?
    capture "$case_label/bootstrap" "${compose[@]}" run -T --rm --no-deps contract-bootstrap || return $?
  fi
  capture "$case_label/provision" "${compose[@]}" run -T --rm --no-deps \
    integration-runner node --import tsx runtime/provision.ts || return $?
  capture "$case_label/backend-start" "${compose[@]}" run -T -d --no-deps --name "$backend_name" backend || return $?
  : > "$work/results/$case_id.started" || return $?
  if [[ "$scenario" == restart ]]; then
    for phase in prepare offline verify; do
      if [[ "$phase" == offline ]]; then
        capture "$case_label/backend-stop" docker stop --time 2 "$backend_name" || return $?
      fi
      if [[ "$phase" == verify ]]; then
        capture "$case_label/backend-restart" docker start "$backend_name" || return $?
      fi
      if [[ "$phase" == verify ]]; then
        capture "$case_label/$phase" "${compose[@]}" run -T --rm --no-deps \
          -e "INTEGRATION_RESTART_PHASE=$phase" -e "INTEGRATION_REPORT_PATH=/artifacts/$case_label/results.xml" \
          integration-runner npm test -- "$relative" || return $?
      else
        capture "$case_label/$phase" "${compose[@]}" run -T --rm --no-deps \
          -e "INTEGRATION_RESTART_PHASE=$phase" \
          integration-runner node --import tsx runtime/restart-phase.ts || return $?
      fi
    done
  else
    capture "$case_label/test" "${compose[@]}" run -T --rm --no-deps \
      -e "INTEGRATION_REPORT_PATH=/artifacts/$case_label/results.xml" \
      integration-runner npm test -- "$relative" || return $?
  fi
  printf 'Integration passed: %s\n' "$case_label"
  return 0
}

cleanup() {
  local status=$? pid started started_at sanitation_status=0 executed_files=0 path command_status=0 published=false project_removed=false
  exec 1>&4 2>&5 4>&- 5>&-
  trap - EXIT
  trap '' INT TERM
  set +e
  # Optional Docker/publication work cannot consume the final two seconds for private keys.
  cleanup_command_deadline=298
  if [[ -n "$watchdog_pid" ]]; then kill "$watchdog_pid" 2>/dev/null; wait "$watchdog_pid" 2>/dev/null; fi
  stop_tracked_command
  if [[ -n "$preparation_pid" ]]; then kill -KILL "$preparation_pid" 2>/dev/null; wait "$preparation_pid" 2>/dev/null; fi
  for pid in "${lane_pids[@]-}"; do [[ -n "$pid" ]] && kill "$pid" 2>/dev/null; done
  for pid in "${lane_pids[@]-}"; do [[ -n "$pid" ]] && wait "$pid" 2>/dev/null; done
  run_bounded 3 "${compose[@]}" logs --no-color > "$DEX_INTEGRATION_ARTIFACTS/shared-services.log" 2>&1 || command_status=$?
  if [[ "$command_status" -ne 0 ]]; then
    printf 'Shared log collection failed or exceeded its budget: %s\n' "$project" >&2
    [[ "$status" -ne 0 ]] || status=$command_status
  fi
  # Shutdown takes priority. Redaction uses an independent network-free container afterward.
  command_status=0
  run_bounded 8 "${compose[@]}" down --volumes --remove-orphans --timeout 2 > "$work/cleanup.log" 2>&1 || command_status=$?
  if [[ "$command_status" -ne 0 ]]; then
    printf 'Owned integration project cleanup failed or exceeded its budget: %s\n' "$project" >&2
    [[ "$status" -ne 0 ]] || status=$command_status
  else
    project_removed=true
  fi
  if [[ -f "$work/preparation.log" ]]; then run_bounded 1 cp "$work/preparation.log" "$DEX_INTEGRATION_ARTIFACTS/preparation-start.log"; fi
  for path in "$work/results/"*.started; do [[ -f "$path" ]] && executed_files=$((executed_files + 1)); done
  printf 'expectedFiles=%s attemptedFiles=%s executedFiles=%s completedFiles=%s exit=%s elapsedBeforeCleanupSeconds=%s budgetSeconds=300\n' \
    "$expected_files" "$attempted_files" "$executed_files" "$completed_files" "$status" "$SECONDS" \
    > "$DEX_INTEGRATION_ARTIFACTS/summary.log"
  if [[ -f "$work/budget-expired" ]]; then run_bounded 1 cp "$work/budget-expired" "$DEX_INTEGRATION_ARTIFACTS/budget.log"; fi
  started_at=$(date -u '+%Y-%m-%dT%H:%M:%SZ')
  started=$SECONDS
  if [[ "$project_removed" == true ]]; then
    sanitize || sanitation_status=$?
  else
    # A killed Compose CLI can leave its test container writing reports. Do not scan or
    # publish until removal of the project has confirmed that those writers are stopped.
    sanitation_status=1
    printf 'Artifact sanitation/publication withheld: project shutdown was not confirmed.\n' >&2
  fi
  timing cleanup-sanitation 0 "$((SECONDS - started))" "$sanitation_status" "$started_at"
  if [[ "$sanitation_status" -ne 0 ]]; then
    printf 'Artifact sanitation failed; raw logs withheld.\n' >&2
    [[ "$status" -ne 0 ]] || status=$sanitation_status
  fi
  command_status=0
  run_bounded 2 docker image rm "$DEX_INTEGRATION_IMAGE" "$DEX_INTEGRATION_BACKEND_IMAGE" > /dev/null 2>&1 || command_status=$?
  if [[ "$command_status" -eq 124 && "$status" -eq 0 ]]; then status=124; fi
  command_status=0
  run_bounded 1 mkdir -p "$artifact_destination" || command_status=$?
  if [[ "$command_status" -ne 0 ]]; then
    printf 'Cannot create integration artifact destination.\n' >&2
    [[ "$status" -ne 0 ]] || status=$command_status
  elif [[ "$sanitation_status" -eq 0 ]]; then
    command_status=0
    run_bounded 2 cp -R "$DEX_INTEGRATION_ARTIFACTS/." "$artifact_destination/" || command_status=$?
    if [[ "$command_status" -ne 0 ]]; then
      printf 'Cannot publish sanitized integration artifacts.\n' >&2
      [[ "$status" -ne 0 ]] || status=$command_status
    else
      published=true
    fi
  else
    if [[ "$project_removed" == false ]]; then
      printf 'Project shutdown was not confirmed; live artifact writers may remain. Raw artifacts withheld.\n' > "$artifact_destination/sanitation.txt"
    else
      printf 'Artifact sanitation failed; raw logs withheld.\n' > "$artifact_destination/sanitation.txt"
    fi
  fi
  command_status=0
  cleanup_command_deadline=300
  run_bounded 2 rm -rf "$work" || command_status=$?
  if [[ "$command_status" -ne 0 ]]; then
    printf 'Private integration work could not be removed within its budget.\n' >&2
    [[ "$status" -ne 0 ]] || status=$command_status
  fi
  if [[ "$published" == true && "$status" -ne 0 ]]; then
    while IFS= read -r line; do
      [[ "$line" =~ ^phase=([^[:space:]]+).*exit=([1-9][0-9]*) ]] || continue
      path="$artifact_destination/${BASH_REMATCH[1]}.log"
      [[ ! -f "$path" ]] || run_bounded 1 tail -n 60 "$path" >&2 || true
    done < "$artifact_destination/timings.log"
  fi
  printf 'Integration files: attempted %s, executed %s, expected %s.\n' "$attempted_files" "$executed_files" "$expected_files"
  printf 'Integration artifacts: %s\n' "$artifact_destination"
  if [[ "$SECONDS" -ge 300 && "$status" -eq 0 ]]; then status=124; fi
  if [[ "$published" == true ]]; then
    printf 'elapsedTotalSeconds=%s budgetSeconds=300 exit=%s\n' "$SECONDS" "$status" >> "$artifact_destination/summary.log"
  fi
  exit "$status"
}

budget_expired() {
  if [[ -f "$work/budget-expired" ]]; then
    printf 'Integration execution stopped to preserve the five-minute total budget.\n' >&2
    if [[ "$aggregate_status" -ne 0 ]]; then exit "$aggregate_status"; fi
    exit 124
  fi
  exit 143
}
trap cleanup EXIT
trap 'exit 130' INT
trap budget_expired TERM

deadline_watchdog() {
  local sleeper= remaining=$((275 - SECONDS))
  trap - EXIT INT TERM
  trap '[[ -z "$sleeper" ]] || { kill -KILL "$sleeper" 2>/dev/null; wait "$sleeper" 2>/dev/null; }; exit 0' TERM INT
  if [[ "$remaining" -gt 0 ]]; then
    sleep "$remaining" 4>&- 5>&- &
    sleeper=$!
    wait "$sleeper" || return 0
  fi
  printf 'Execution deadline reached at 275 seconds; reserving 25 seconds for cleanup.\n' > "$work/budget-expired"
  kill -TERM "$$"
}
deadline_watchdog 4>&- 5>&- &
watchdog_pid=$!

capture localnet-source "$repo_root/scripts/prepare-localnet.sh"
tar -C "$repo_root/backend" --exclude='./node_modules' --exclude='./dist' --exclude='./build' \
  --exclude='./src/canton/generated' --exclude='./src/canton/package-ids.generated.ts' -cf - . \
  | tar -C "$work/backend" -xf -
capture shared-services-start "${compose[@]}" up -d --no-build postgres keycloak
capture build "${compose[@]}" build contract-runtime-builder backend integration-runner
image_ready=true
capture shared-services-ready "${compose[@]}" up -d --no-build --wait --wait-timeout 120 postgres keycloak
capture databases "${compose[@]}" exec -T postgres bash /integration/init-databases.sh "$expected_files"
printf 'Integration: preparation-start (background)\n'
preparation_started=$SECONDS
"${compose[@]}" up -d --no-build backend-prepare </dev/null 3<&- 4>&- 5>&- > "$work/preparation.log" 2>&1 &
preparation_pid=$!
capture shared-localnet "${compose[@]}" up -d --no-build --wait --wait-timeout 180 application-participant
capture preparation-ready wait_preparation
capture warm-identity "${compose[@]}" run -T --rm --no-deps integration-runner node --import tsx runtime/provision.ts --prepare-operator
capture warm-bootstrap "${compose[@]}" run -T --rm --no-deps contract-bootstrap
capture warm-provision "${compose[@]}" run -T --rm --no-deps integration-runner node --import tsx runtime/provision.ts --warm
capture shared-services-identity shared_services_identity

while [[ "$completed_files" -lt "$expected_files" ]]; do
  collected_this_cycle=false
  for ((slot=0; slot<workers; slot++)); do
    pid=${lane_pids[$slot]:-}
    if [[ -n "$pid" ]] && ! kill -0 "$pid" 2>/dev/null; then
      lane_status=0
      wait "$pid" || lane_status=$?
      case_id=${lane_case_ids[$slot]}
      if [[ -f "$work/results/$case_id.result" ]]; then
        read -r reported_status duration < "$work/results/$case_id.result"
        [[ "$reported_status" -eq "$lane_status" ]] || lane_status=1
      else
        duration=0
        [[ "$lane_status" -ne 0 ]] || lane_status=1
      fi
      recent_durations+=("$duration")
      completed_files=$((completed_files + 1))
      collected_this_cycle=true
      if [[ "$lane_status" -ne 0 ]]; then
        printf 'Integration failed: %s/%s (exit %s)\n' "${case_scenarios[$((case_id - 1))]}" \
          "$(basename -- "${case_files[$((case_id - 1))]}" .test.ts)" "$lane_status" >&2
        if [[ "$aggregate_status" -eq 0 ]]; then aggregate_status=$lane_status; fi
      fi
      lane_pids[$slot]=
    fi
    if [[ -z "${lane_pids[$slot]:-}" && "$attempted_files" -lt "$expected_files" ]]; then
      queue_index=$attempted_files
      case_id=$((queue_index + 1))
      lane_started_seconds[$slot]=$SECONDS
      case_lane "$case_id" "${case_files[$queue_index]}" "${case_scenarios[$queue_index]}" </dev/null 3<&- &
      lane_pids[$slot]=$!
      lane_case_ids[$slot]=$case_id
      attempted_files=$((attempted_files + 1))
    fi
  done
  if [[ "$collected_this_cycle" == true && "$completed_files" -ge "$workers" && "$((completed_files * 2))" -ge "$expected_files" && "$completed_files" -lt "$expected_files" ]]; then
    samples=${#recent_durations[@]}
    sample_start=$((samples - workers))
    [[ "$sample_start" -ge 0 ]] || sample_start=0
    duration_total=0
    for ((sample=sample_start; sample<samples; sample++)); do duration_total=$((duration_total + recent_durations[sample])); done
    mean=$(((duration_total + samples - sample_start - 1) / (samples - sample_start)))
    remaining=$((expected_files - completed_files))
    unstarted=$((expected_files - attempted_files))
    remaining_work=$((unstarted * mean))
    max_active_remaining=0
    for ((slot=0; slot<workers; slot++)); do
      [[ -n "${lane_pids[$slot]:-}" ]] || continue
      active_age=$((SECONDS - lane_started_seconds[slot]))
      active_remaining=$((mean - active_age))
      [[ "$active_remaining" -ge 0 ]] || active_remaining=0
      remaining_work=$((remaining_work + active_remaining))
      if [[ "$active_remaining" -gt "$max_active_remaining" ]]; then max_active_remaining=$active_remaining; fi
    done
    remaining_span=$(((remaining_work + workers - 1) / workers))
    if [[ "$max_active_remaining" -gt "$remaining_span" ]]; then remaining_span=$max_active_remaining; fi
    estimated_finish=$((SECONDS + remaining_span + 25))
    printf 'completedFiles=%s remainingFiles=%s unstartedFiles=%s recentMeanSeconds=%s projectedTotalSeconds=%s budgetSeconds=300\n' \
      "$completed_files" "$remaining" "$unstarted" "$mean" "$estimated_finish" >> "$DEX_INTEGRATION_ARTIFACTS/projection.log"
    if [[ "$estimated_finish" -gt 300 ]]; then
      printf 'Projection exceeds total budget: %s seconds; stopped early with %s files remaining.\n' \
        "$estimated_finish" "$remaining" > "$work/budget-expired"
      if [[ "$aggregate_status" -ne 0 ]]; then exit "$aggregate_status"; fi
      exit 124
    fi
  fi
  [[ "$completed_files" -ge "$expected_files" ]] || sleep 0.2
done
capture shared-services-final shared_services_identity
executed_files=0
for path in "$work/results/"*.started; do [[ -f "$path" ]] && executed_files=$((executed_files + 1)); done
if [[ "$attempted_files" -ne "$expected_files" || "$executed_files" -ne "$expected_files" ]]; then
  printf 'Integration count mismatch: attempted %s, executed %s, expected %s.\n' "$attempted_files" "$executed_files" "$expected_files" >&2
  if [[ "$aggregate_status" -eq 0 ]]; then aggregate_status=1; fi
fi
exit "$aggregate_status"
