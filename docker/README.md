# Development Docker stack

Run `make docker-run` or `docker compose -f docker/compose.dev.yaml` from the
repository root. `compose.dev.yaml` is the sole Compose entry point, explicitly
for local development, and defaults to the project name `canton-dex`. Set
`COMPOSE_PROJECT_NAME` and `COMPOSE_FILE` to use an isolated stack and ports.

`make docker-run` builds the development images while the existing infrastructure
starts. It then waits for the application and provisions the wallet client.
Concurrent invocations for the same Docker context and Compose project are rejected.
A failed invocation stops only containers it started; containers already
running before that invocation are preserved.

- `backend/Dockerfile`: Compose uses the `development` target for API, bootstrap,
  tests and CLI commands. Each start checks the mounted sources and reuses matching
  dependencies, generated types and compiled output. Changed inputs trigger a
  dependency install or a clean compile. Per-container volumes isolate
  `node_modules`, `dist` and generated types. `backend-dependencies` prepares npm
  dependencies alongside contracts and infrastructure. `backend-prepare` then
  consumes the exact generated package IDs from the completed DAR generation and
  publishes immutable seeds for those private volumes.
  The `runtime` and `test` targets remain available for standalone builds and CI.
- `frontend/Dockerfile`: development tools; Compose mounts `frontend/` and
  `client/`. `frontend-prepare` installs their dependencies while the infrastructure
  starts. Each frontend start validates its dependency cache; Vite reads both
  sources directly. Client development dependencies remain available for tests;
  only the client's redundant Docker install-time build is skipped.
- `contracts/Dockerfile`: the `runtime` target contains the exact native Daml
  compiler bundled with SDK 3.5.7. `contract-runtime-builder` mounts `contracts/` and runs its
  `scripts/build-runtime-contracts.sh` helper. Runtime source or toolchain changes
  compile a temporary copy into an immutable DAR generation containing both DARs
  and their generated package IDs; matching inputs reuse a verified
  generation. Startup builds the delegation API, DEX and faucet, while `make test`
  still builds and runs the complete test projects using `contract-builder`, the
  separate `full` SDK target in the `test` profile. Bootstrap validates the DAR
  checksums and package IDs, then uploads only when packages or vetting are missing.
- `client/`: library used by the frontend; no separate image.

The pinned LocalNet release supplies the infrastructure healthchecks and bootstrap.
Readiness probes poll once per second during initial startup, so each ready
dependency can unblock the next service promptly. Their ordinary polling intervals
remain unchanged.
The startup interval requires [Docker Engine 25+](https://docs.docker.com/reference/dockerfile/#healthcheck).
The application participant starts alongside Splice and waits for an initialized,
active sequencer before connecting. Its readiness marker still requires an active
synchronizer connection and the traffic grant.

LocalNet defaults to the `full` profile, retaining its upstream participants and
validators. The DEX maps its `DEX_LOCALNET_PROFILE` selector to the release's generic
`LOCALNET_PROFILE` through the include environment files. For DEX-only development,
run `DEX_LOCALNET_PROFILE=dex-only make docker-run` to select LocalNet `minimal`:
the synchronizer, mediator, SV, Scan and SV validator remain available, while the
upstream AppProvider and AppUser participants and validators are disabled in both
configuration and healthchecks. The DEX uses its own application participant and
token registries.
Profile changes require container recreation and preserve existing databases.
The SV participant, sequencer and mediator initialize fresh identities directly
in Canton with Splice's expected identifier, avoiding its empty-identity grace
waits. Existing persisted IDs, keys and topology are resumed unchanged.

## Apply changes

For backend, frontend or client source/package changes, restart the affected
service without rebuilding its image:

```sh
docker compose -f docker/compose.dev.yaml restart backend frontend
```

Vite also reloads frontend/client source changes while running. Bootstrap, tests
and CLI commands validate the current backend sources each time they run. They
use matching seeds when available and prepare their private outputs otherwise.
Preparation failure stops the command; it never falls back to stale compiled
sources. The npm download cache and immutable seeds live in named volumes, separate
from the API's writable outputs.

For contract changes, rebuild the mounted sources, publish the DARs, then restart
the API in that order (with the stack running):

```sh
docker compose -f docker/compose.dev.yaml run --rm --no-deps contract-runtime-builder && \
docker compose -f docker/compose.dev.yaml run --rm --no-deps contract-bootstrap && \
docker compose -f docker/compose.dev.yaml restart backend
```

Package IDs are generated from DPM's JSON metadata for the built DARs and ignored
by Git. Local backend commands rebuild contracts when their sources change or
the IDs are missing. `make build-contracts` and `make test` also regenerate them;
never edit or commit `backend/src/canton/package-ids.generated.ts`.
Compose copies the file from the completed DAR generation before compiling the
backend; its compile cache includes those IDs. For a standalone runtime
image, use `make build-backend-image`; it generates the IDs before building the
backend image. Backend CI follows the same order for runtime and test images.
Incompatible contract generations or database schemas still require an intentional
local state reset with `make docker-reset`; restarts never reset state automatically.

Dockerfile/toolchain changes require an image rebuild. Compose or environment
changes require container recreation, for example:

```sh
docker compose -f docker/compose.dev.yaml up -d --force-recreate backend frontend
```

## Demo parties

Bootstrap provisions all demo profiles from
[DEMO_PARTIES](../backend/src/demo/parties.ts). The Keycloak realm has
no static users. See [demo parties and Keycloak users](../README.md#demo-parties-and-keycloak-users)
for the precreated parties and login credentials.

For traders, create an account and register its external party for MetaMask
signing through the
[trader onboarding flow](../README.md#onboarding-and-creating-users).

## Change the operator

Only the active operator can use the ordinary administration endpoints.

DVV can propose any valid Canton party, represented below as `SUCCESSOR_PARTY`, without
configuring that party's signing identity. To accept or reject through the API or
CLI, and to run the backend as that party, register its already-provisioned service
identity in `DEX_OPERATOR_IDENTITIES`: a JSON array of objects with `userId`,
`clientId`, and `clientSecret`. Set it in `docker/env/backend.env`, shared by
bootstrap, runtime, and CLI commands. Each Ledger API service user must have
`primaryParty` set to its operator party, `CanActAs` that party, and `CanReadAs`
the DVV party. API and UI acceptance require an `OPERATOR` account bound to that
party. For UI onboarding, provision its browser Ledger API user in the DEX identity
provider with `IdentityProviderAdmin` rights. Bootstrap does not create these
additional parties, OAuth clients, browser accounts, or fixture records.
Recreate the backend after adding service identities.

1. Sign in as **dvv**, open **Operator succession**, enter `SUCCESSOR_PARTY` in the successor field, and propose the change.
2. Sign in with the successor's account, open **Operator succession**, and accept. The proposal and
   acceptance each cover every pool in one ledger transaction.
3. Wait for pending requests to be released. Approve trader access after completing
   the successor's offchain review, then use the ordinary pool controls to **Resume**.

The backend pauses every pool before proposing and retires the previous operator's
pool factories with its delegations. Pending pool-creation proposals can no longer
be accepted through those factories. After acceptance, it prepares the successor's
faucet and pool factory and switches its active identity automatically.
Once that party's identity is registered, acceptance needs no environment edit
or backend restart. It confirms earlier submissions before cancelling unresolved
requests; Resume stays blocked until cleanup finishes.
A restart reads the current operator from the ledger instead of reverting to the
initial development operator.

The successor can reject and DVV can withdraw a proposal. Neither action restores
the revoked delegation; the pools remain paused until another proposal is accepted.
The CLI uses the same venue-wide flow and selects the configured signing identity:

```sh
./scripts/change-operator.sh propose SUCCESSOR_PARTY
./scripts/change-operator.sh accept
./scripts/change-operator.sh reject
./scripts/change-operator.sh withdraw
./scripts/change-operator.sh approve-access POOL_CID TRADER_PARTY
```

The backend resolves registered identities by their Ledger API users' parties,
and requires the same current operator across all pools. See
[operator succession](../docs/flows/pool-swap.md#operator-succession) for the contract flow.

## Paths

`compose.dev.yaml` owns service wiring, ports, healthchecks, volumes, and environment
files. Paths in it are relative to `docker/`. Each image uses its layer as the
build context and keeps a `.dockerignore` there. Use absolute host paths for extra
CLI bind mounts, such as `-v "$PWD":/workspace:ro`, to avoid resolving them under
`docker/`.

`localnet/compose.override.yaml` supplies only DEX Keycloak ports, realm and theme.
`localnet/application.env` sets the application participant's one-party allocation
limit and cumulative 1 GiB development traffic allowance through LocalNet options.
The release owns participant bootstrap, node identities, startup timing and profile
configuration; the DEX does not duplicate those files. Override paths are relative
to the first file in that include group,
`.deps/cn-localnet/infra/compose.yaml`. Keep the Keycloak theme's frontend assets
as directory mounts. LocalNet release archives remain in `artifacts/`.

`env/` contains local development configuration. Preserve the project name and
named volumes when reorganizing the stack; use `make docker-reset` only for an
intentional state reset.
