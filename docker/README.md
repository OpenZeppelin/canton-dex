# Development Docker stack

Start the stack with `make docker-run` from the repository root. Use
`docker compose -f docker/compose.dev.yaml` for the maintenance commands below.
`compose.dev.yaml` is the base Compose entry point for local development
and the integration overlay, and defaults to the project name `canton-dex`. Set
`COMPOSE_PROJECT_NAME` and `COMPOSE_FILE` to use an isolated stack and ports.

`make docker-run` builds the development images while the existing infrastructure
starts. It then waits for the application and provisions the wallet client.
Concurrent invocations for the same Docker context and Compose project are rejected.
A failed invocation stops only containers it started; containers already
running before that invocation are preserved.

- `backend/Dockerfile`: Compose uses the `development` target for API, bootstrap,
  unit tests and CLI commands. Each start checks the mounted sources and reuses matching
  dependencies, generated types and compiled output. Changed inputs trigger a
  dependency install or a clean compile. Per-container volumes isolate
  `node_modules`, `dist` and generated types. `backend-dependencies` prepares npm
  dependencies alongside contracts and infrastructure. `backend-prepare` then
  consumes the exact generated package IDs from the completed DAR generation and
  publishes immutable seeds for those private volumes.
  The `runtime` target remains available for standalone builds and CI.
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
  generation. Startup builds the DEX and faucet, while `make test-contracts`
  still builds and runs the complete test projects using `contract-builder`, the
  separate `full` SDK target in the `test` profile. Bootstrap validates the DAR
  checksums and package IDs, then uploads only when packages or vetting are missing.
- `client/`: library used by the frontend; no separate image.

The pinned LocalNet release supplies the infrastructure healthchecks and bootstrap.
Readiness probes poll once per second during initial startup, so each ready
dependency can unblock the next service promptly. Their ordinary polling intervals
remain unchanged.
The startup interval requires [Docker Engine 25+](https://docs.docker.com/reference/dockerfile/#healthcheck).
The backend and frontend probes use native `curl` and consume the response
body before reporting success, avoiding a Node process on each probe.
The application participant starts after the infrastructure is healthy and waits
for an initialized, active sequencer before connecting. Its readiness marker still
requires an active synchronizer connection and the traffic grant.

LocalNet uses the release's `minimal` profile: SV, sequencer, mediator, Scan, SV
validator and the separate application participant. The DEX uses that application
participant; the AppProvider and AppUser demo participants and validators are not
started. Keycloak realms and persisted databases remain available. Set
`LOCALNET_PROFILE=full` when those additional demo nodes are needed, and recreate
the affected containers to apply the profile.
The SV participant, sequencer and mediator initialize fresh identities directly
in Canton with Splice's expected identifier, avoiding its empty-identity grace
waits. Existing persisted IDs, keys and topology are resumed unchanged.

## CPU budget

Every development service, including preparation and the contract test profile,
has a CPU quota. The eight long-running services total **6.5 CPU cores** by default:

| Service | CPU cores | Override |
| --- | ---: | --- |
| Canton | 1.5 | `DEX_CANTON_CPUS` |
| Application participant | 1.5 | `DEX_PARTICIPANT_CPUS` |
| Splice | 1.5 | `DEX_SPLICE_CPUS` |
| LocalNet PostgreSQL | 0.5 | `DEX_POSTGRES_CPUS` |
| Keycloak | 0.5 | `DEX_KEYCLOAK_CPUS` |
| Backend | 0.5 | `DEX_BACKEND_CPUS` |
| Application PostgreSQL | 0.25 | `DEX_APP_DB_CPUS` |
| Frontend | 0.25 | `DEX_FRONTEND_CPUS` |

Both contract builders receive 1 CPU each (`DEX_CONTRACT_BUILD_CPUS`). Backend
dependency preparation and bootstrap receive 0.25 each (`DEX_DEPENDENCIES_CPUS`,
`DEX_BOOTSTRAP_CPUS`); backend and frontend preparation receive 0.5 each
(`DEX_BACKEND_PREPARE_CPUS`, `DEX_FRONTEND_PREPARE_CPUS`). All 14 service definitions
sum to 10 CPUs if started together, including the optional test builder. Normal
startup runs a smaller set because preparation dependencies serialize some work.

These are per-container quotas, not a Docker-wide budget. Additional `compose run`
containers, replicas and separate projects each get their own quota. The integration
runner receives 0.5 CPU (`DEX_INTEGRATION_RUNNER_CPUS`); each integration worker adds
its own runner and backend. Use `INTEGRATION_WORKERS=1` for diagnosis alongside the
development stack. Image builds, Docker Desktop overhead and host processes such as
Ollama are outside these service quotas. CPU quotas also do not cap RAM or GPU usage.

To persist an override, export it in the shell that starts Compose, then recreate
the affected service with `up -d --no-build --no-deps SERVICE`. A restart alone does
not change its quota. Avoid increasing several quotas during a model/traffic
comparison; keep the same budget across measurement phases.

## Apply changes

For backend, frontend or client source/package changes, restart the affected
service without rebuilding its image:

```sh
docker compose -f docker/compose.dev.yaml restart backend frontend
```

Vite also reloads frontend/client source changes while running. Bootstrap, unit tests
and CLI commands validate the current backend sources each time they run. They
use matching seeds when available and prepare their private outputs otherwise.
Preparation failure stops the command; it never falls back to stale compiled
sources. The npm download cache and immutable seeds live in named volumes, separate
from the API's writable outputs.

Vite uses filesystem notifications by default. If the host's bind mounts do not
deliver file changes, enable polling with
`CHOKIDAR_USEPOLLING=true docker compose -f docker/compose.dev.yaml up -d --no-deps --force-recreate frontend`.
Polling checks files every 300 ms; `CHOKIDAR_INTERVAL` overrides that interval.

For contract changes, rebuild the mounted sources, publish the DARs, then restart
the API in that order (with the stack running):

```sh
docker compose -f docker/compose.dev.yaml run --rm --no-deps contract-runtime-builder && \
docker compose -f docker/compose.dev.yaml run --rm --no-deps contract-bootstrap && \
docker compose -f docker/compose.dev.yaml restart backend
```

Package IDs are generated from DPM's JSON metadata for the built DARs and ignored
by Git. Local backend commands rebuild contracts when their sources change or
the IDs are missing. `make build-contracts` and `make test-contracts` also regenerate them;
never edit or commit `backend/src/canton/package-ids.generated.ts`.
Compose copies the file from the completed DAR generation before compiling the
backend; its compile cache includes those IDs. Backend CI generates the IDs before
building its runtime image.
Incompatible contract generations or database schemas still require an intentional
local state reset with `make docker-reset`; restarts never reset state automatically.
Token package changes have additional [compatibility requirements](#token-package-compatibility).

Dockerfile/toolchain changes require an image rebuild. Compose or environment
changes require container recreation, for example:

```sh
docker compose -f docker/compose.dev.yaml up -d --force-recreate backend frontend
```

### Token package compatibility

The DEX vendors the unmodified OpenZeppelin CIP-0112 token and its dependencies;
Docker builds the DEX and faucet against these DARs. It does not rebuild the
upstream token or Splice interfaces. The [dependency manifest](../contracts/dars/manifest.yaml)
records the exact artifacts, and [token dependencies](../contracts/dars/README.md)
describes their source and reproduction.

The official Splice 0.8.3 interface packages have different IDs from the locally
built interfaces used by earlier DEX deployments. Their package names and
versions are the same, so a participant cannot vet both generations together.
Recompiling the DEX and faucet also changes their package IDs while retaining
their current names and versions. Treat these artifacts as one new generation.
Existing holdings, allocations and pool factory references also retain the old
identities. Rebuilding and restarting the application does not migrate that state.

Use `make test-integration` to validate the current packages on an isolated ledger.
To replace a disposable development environment, first preserve any state you
need, then run `make docker-reset` and `make docker-run`. The reset deletes local
ledger, user and application state. Preserving an existing ledger requires a
separate state migration; no automatic migration is provided.

## Integration tests

From the repository root, with Docker Engine 25+, Compose 2.27+, Make and tar,
run `make test-integration`, or `make test-integration SCENARIO=swap` for one
feature. Use `make test-integration SCENARIO=swap-lifecycle` for only
`integration/scenarios/swap/lifecycle.test.ts`. List selectors with
`bash integration/runtime/run.sh --list`: each feature selects all its direct
test files, and `feature-stem` selects one file. Feature folders live under
`integration/scenarios/`. Shared actions and assertions live
in `integration/tools/`; Docker and runner scripts live in `integration/runtime/`.

Add a `*.test.ts` directly inside a feature folder and use `withContext` with
the shared actions. Each file gets fresh state; keep related cases together when
they can share that state. The runner discovers new files automatically, without
changes to Make, CI or a scenario catalogue. For restart scenarios, the runner
prepares pending requests and performs authorized ledger withdrawals while the
backend is stopped. Tests verify the outcomes after the backend starts again.

The runner reuses this Compose base in an isolated project. The official Canton
sandbox runs the participant, sequencer and mediator in one JVM, with PostgreSQL
storage and Keycloak authentication. Canton, PostgreSQL and Keycloak start once
and remain shared for the invocation. Each test file gets
a fresh DEX database with the production schema, its own backend and a unique
namespace for operator, DVV, issuer and trader identities. Eight configurable
worker lanes run independent files against that shared real ledger. Images,
contracts and backend output are built once; workers reuse the compiled outputs
through read-only volumes.

Set `INTEGRATION_WORKERS` to an integer from 1 to 16 to change the default of
eight lanes, for example `INTEGRATION_WORKERS=4 make test-integration`.

CI runs the full suite in one job on every PR, push to `main` and manual run.

Published ports are disabled and the frontend stays stopped. Cleanup removes only
the invocation's containers and volumes. The runner can run alongside the
development stack without a `make docker-run` prerequisite. Vitest output and
failure logs appear in the console with secrets removed. The runner removes its
temporary logs and private actor state after execution.

Cases use the public client, real secp256k1 signatures and SQL/ledger assertions.
The only SQL seed creates a successor account/role. Browser, MetaMask and Snap
compatibility remain separate.

The faucet tests include real waits of about 40 and 45 seconds to check a mint
signed near its deadline and an expired claim prepared again without a second
mint. Other files continue running while the faucet worker waits.

| Feature                               | `SCENARIO`            | Initial coverage                                                                                     |
| ------------------------------------- | --------------------- | ---------------------------------------------------------------------------------------------------- |
| Onboarding                            | `onboarding`          | KYC decisions, external-party registration, signatures, ownership and idempotency.                   |
| Test-token faucet                     | `faucet`              | Chosen amounts, signed claims, deadlines, retries, recovery and no duplicate mint.                  |
| Pools                                 | `pool`                | Proposals, pricing, DVV decisions, catalogue, permissions and pause/resume.                          |
| Swaps                                 | `swap`                | Both directions, signed limits, expired-fund recovery, activity filters, pagination and privacy.     |
| Liquidity                             | `liquidity`           | Initial/proportional deposits, refunds, positions, LP mint/burn and allocation recovery.             |
| Settlement                            | `settlement`          | Manual/automatic queues, batches, single requests, preview, defer/requeue and rejected-fund returns. |
| Operator succession                   | `operator-succession` | Accept/reject/withdraw, authority transfer and pending-fund returns.                                 |
| Backend restart                       | `restart`             | Persisted policies/requests, offline withdrawal and reconciliation.                                  |
| CC traffic and rewards                | —                     | Pending API; outside the suite.                                                                      |
| Independent delegation administration | —                     | Pending API; outside the suite.                                                                      |

## Demo parties

Bootstrap provisions all demo profiles from
[DEMO_PARTIES](../backend/src/demo/parties.ts). The Keycloak realm has
no static users. See [demo parties and Keycloak users](../README.md#demo-parties-and-keycloak-users)
for the precreated parties and login credentials.

For traders, create an account and register its external party for MetaMask
signing through the
[trader onboarding flow](../README.md#onboarding-and-creating-users).

## Change the operator

Each pool's current operator can use its administration endpoints once its configured identity is ready. Different pools can have different operators.
An operator that loses its last pool also loses ordinary administration access,
including pool-creation proposals. Before any pool exists, the initial bootstrap
operator can administer the venue. A configured successor can still read and decide
its succession invitations without an existing pool assignment.

For the UI and API, DVV chooses a configured operator. Register the successor's
already-provisioned service identity in `DEX_OPERATOR_IDENTITIES` before proposing
the change: a JSON array of objects with `userId`,
`clientId`, and `clientSecret`. Set it in `docker/env/backend.env`, shared by
bootstrap, runtime, and CLI commands. Each Ledger API service user must have
`primaryParty` set to its operator party, `CanActAs` that party, and `CanReadAs`
the DVV party. API and UI acceptance require an `OPERATOR` account bound to that
party. For UI onboarding, provision its browser Ledger API user in the DEX identity
provider with `IdentityProviderAdmin` rights. Bootstrap does not create these
additional parties, OAuth clients, browser accounts, or fixture records.
Recreate the backend after adding service identities.

1. Sign in as **dvv**, open **Active pools**, and click **Propose successor** on the target pool. Choose the successor and propose the change.
2. Sign in with the successor's account, open its succession invitation from **Notifications**, and accept that pool's proposal.
3. Follow activation in the invitation view and wait for pending requests to be released. Open **Pool access** after completing
   the successor's offchain review, then use the ordinary pool controls to **Resume**.

The backend pauses the selected pool before proposing. Acceptance changes that
pool's operator and delegation. Other pools retain their operators and remain available.
The backend resolves the configured signing identity for each pool automatically.
Once that party's identity is registered, acceptance needs no environment edit
or backend restart. It confirms earlier submissions before cancelling unresolved
requests; Resume stays blocked until cleanup finishes.
A restart reads each pool's current operator from the ledger instead of reverting
its assignment to the initial development operator.

The successor can decline and DVV can withdraw a pool's proposal. Neither action restores
the revoked delegation; that pool remains paused until another proposal is accepted.
Only DVV sees **Active pools**. Operators receive notifications for their own succession
invitations and administer their assigned pools.

The legacy CLI can propose a valid Canton party, represented below as `SUCCESSOR_PARTY`,
before its signing identity is configured; acceptance and rejection require that identity.
It retains an explicit all-pools flow: `propose`, `accept`, `reject`, and
`withdraw` apply to every pool, using the configured signing identity. `approve-access`
targets the supplied pool:

```sh
./scripts/change-operator.sh propose SUCCESSOR_PARTY
./scripts/change-operator.sh accept
./scripts/change-operator.sh reject
./scripts/change-operator.sh withdraw
./scripts/change-operator.sh approve-access POOL_CID TRADER_PARTY
```

CLI `propose`, `accept`, and `reject` require every pool to have the same current
operator; `accept` and `reject` also require one proposal per pool naming the same
successor. Use the UI or API when pool operators differ. CLI `withdraw` removes all
active proposals. An all-pools proposal also retires the previous operator's factories.

Pool administration follows current ownership. Recovery of journaled operator
commands retains their recorded actor, even after a restart or loss of its last pool. See
[operator succession](../docs/flows/pool-swap.md#operator-succession) for the contract flow.

## Paths

`compose.dev.yaml` owns service wiring, ports, healthchecks, volumes, and environment
files. Paths in it are relative to `docker/`. Each image uses its layer as the
build context and keeps a `.dockerignore` there. Use absolute host paths for extra
CLI bind mounts, such as `-v "$PWD":/workspace:ro`, to avoid resolving them under
`docker/`.

`localnet/compose.override.yaml` supplies DEX Keycloak ports, realm and theme,
and CPU quotas for the five LocalNet infrastructure services.
`localnet/application.env` selects the minimal profile and sets the application
participant's one-party allocation limit and maximum cumulative development traffic
allowance (`9223372036854775807` bytes, approximately 8 EiB) through LocalNet options.
The release owns participant bootstrap, node identities, startup timing and profile
configuration; the DEX does not duplicate those files. Override paths are relative
to the first file in that include group,
`.deps/cn-localnet/infra/compose.yaml`. Keep the Keycloak theme's frontend assets
as directory mounts. LocalNet release archives remain in `artifacts/`.

`env/` contains local development configuration. Preserve the project name and
named volumes when reorganizing the stack; use `make docker-reset` only for an
intentional state reset.
